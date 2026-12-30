import { setImmediate as nextTick } from 'node:timers/promises';
import type { Connection, Publisher } from 'rabbitmq-client';
import { errorMessage, Loop, sleep, withTimeout } from '../../shared/async.js';
import { exchangeFor } from '../../shared/broker/names.js';
import type { Logger } from '../../shared/logger.js';
import { currentTraceparent, inSpan, SpanKind } from '../../shared/tracing.js';
import type { Metrics } from '../observability/metrics.js';
import type { OutboxItem, OutboxStore } from './infra/outbox-store.js';
import type { Topology } from './infra/topology.js';

export type RelayOptions = { batchSize: number; leaseMs: number; pollMs: number; publishTimeoutMs: number; topologySyncMs: number };

class UnroutableError extends Error {
  constructor(queue: string) {
    super(`mensagem nao roteavel: fila ${queue} inexistente`);
  }
}

/** Publica o outbox. Seguro com varias replicas: cada lote e reservado com SKIP LOCKED + lease. */
export class Relay {
  private readonly publisher: Publisher;
  private readonly returned = new Set<string>();
  private readonly loops: Loop[];

  constructor(
    private readonly connection: Connection,
    private readonly store: OutboxStore,
    private readonly topology: Topology,
    /** Filas que devem existir mesmo sem mensagem, para os consumidores se conectarem. */
    private readonly expectedQueues: () => Promise<string[]>,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly options: RelayOptions,
  ) {
    this.publisher = connection.createPublisher({ confirm: true });
    this.publisher.on('basic.return', (message) => {
      if (message.messageId) this.returned.add(message.messageId);
    });
    const report = (what: string) => (err: unknown) => this.logger.error({ err }, what);
    this.loops = [
      new Loop(options.pollMs, () => this.tick(), report('falha no ciclo do relay')),
      new Loop(options.topologySyncMs, () => this.syncTopology(), report('falha ao sincronizar filas')),
    ];
  }

  start(): void {
    for (const loop of this.loops) loop.start();
  }

  async stop(): Promise<void> {
    await Promise.all(this.loops.map((l) => l.stop()));
    await this.publisher.close();
  }

  private async syncTopology(): Promise<void> {
    if (!this.connection.ready) return;
    for (const queue of await this.expectedQueues()) await this.topology.ensureQueue(queue);
  }

  /** Devolve true se o lote veio cheio, sinal de que ha mais a publicar. */
  async tick(): Promise<boolean> {
    // Broker fora: nao reserva. O outbox acumula no Postgres e a API segue aceitando.
    if (!this.connection.ready) return false;
    const items = await this.store.claim(this.options.batchSize, this.options.leaseMs);
    if (!items.length) return false;

    const published: string[] = [];
    const failed: { id: string; error: string }[] = [];
    await Promise.all(
      items.map(async (item) => {
        try {
          await this.publish(item);
          published.push(item.id);
        } catch (err) {
          failed.push({ id: item.id, error: errorMessage(err) });
        }
      }),
    );
    await this.store.markPublished(published);
    this.metrics.outboxPublished.inc({ result: 'publicado' }, published.length);
    if (failed.length) {
      this.metrics.outboxPublished.inc({ result: 'falha' }, failed.length);
      this.logger.error({ count: failed.length, reason: failed[0]!.error }, 'publicacoes do outbox falharam; serao repetidas');
      await this.store.release(failed, 2_000);
      await sleep(250);
    }
    return items.length === this.options.batchSize;
  }

  private publish(item: OutboxItem): Promise<void> {
    const attributes = { 'messaging.system': 'rabbitmq', 'messaging.destination.name': item.routingKey, 'messaging.message.id': item.id };
    return inSpan('publicar', { kind: SpanKind.PRODUCER, parent: item.traceparent, attributes }, () => this.send(item, currentTraceparent()));
  }

  private async send(item: OutboxItem, traceparent: string | null): Promise<void> {
    await this.topology.ensureQueue(item.routingKey);
    const send = this.publisher.send(
      {
        exchange: exchangeFor(item.routingKey),
        routingKey: item.routingKey,
        mandatory: true,
        durable: true,
        messageId: item.id,
        ...(traceparent ? { headers: { traceparent } } : {}),
      },
      { ...(item.chunkId ? { chunkId: item.chunkId, jobId: item.jobId } : { deliveryId: item.deliveryId, messageId: item.messageId }), traceparent },
    );
    await withTimeout(send, this.options.publishTimeoutMs, 'broker nao confirmou a tempo');
    // O broker envia basic.return antes do confirm, mas o rabbitmq-client emite o evento via setImmediate,
    // DEPOIS de send() resolver. Sem ceder um ciclo, a mensagem perdida seria marcada como publicada.
    await nextTick();
    if (this.returned.delete(item.id)) {
      this.metrics.outboxUnroutable.inc();
      this.topology.forget(item.routingKey);
      throw new UnroutableError(item.routingKey);
    }
  }
}
