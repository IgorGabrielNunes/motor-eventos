import { ConsumerStatus, type AsyncMessage, type Connection, type Consumer } from 'rabbitmq-client';
import { Loop } from '../../shared/async.js';
import { deliveryQueue } from '../../shared/broker/names.js';
import type { CircuitBreaker, CircuitState } from '../../shared/circuit/circuit-breaker.js';
import type { SecretBox } from '../../shared/crypto/secret-box.js';
import type { Database } from '../../shared/db/database.js';
import { isUuid } from '../../shared/ids.js';
import { withLogContext, type Logger } from '../../shared/logger.js';
import { activeSecrets } from '../catalog/catalog.service.js';
import type { Metrics } from '../observability/metrics.js';
import type { DeliverMessage, NamedTarget } from './deliver-message.js';

type Slot = { target: NamedTarget; consumer: Consumer | null; prefetch: number; resizing: Promise<void> | null };

/** Le a referencia que o relay publicou; null se a mensagem nao veio dele. */
export function parseReference(message: AsyncMessage): { deliveryId: string; messageId: string; dispatchId: string; traceparent: string | null } | null {
  const body = message.body as { deliveryId?: unknown; messageId?: unknown } | null;
  if (!body || !isUuid(body.deliveryId) || !isUuid(body.messageId) || !isUuid(message.messageId)) return null;
  const traceparent: unknown = message.headers?.['traceparent'];
  return { deliveryId: body.deliveryId, messageId: body.messageId, dispatchId: message.messageId, traceparent: typeof traceparent === 'string' ? traceparent : null };
}

/**
 * Mantem um consumidor por destino conforme o cadastro e o circuito. Consulta o Postgres periodicamente:
 * criar, pausar ou alterar destino reflete aqui sem restart e sem depender do Redis.
 */
export class DestinationSupervisor {
  private readonly slots = new Map<string, Slot>();
  private readonly loop: Loop;
  private stopping = false;

  constructor(
    private readonly connection: Connection,
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly circuit: CircuitBreaker,
    private readonly deliver: DeliverMessage,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly options: { syncMs: number; probeTtlMs: number },
  ) {
    this.loop = new Loop(options.syncMs, () => this.sync(), (err) => logger.error({ err }, 'falha ao sincronizar destinos'));
  }

  start(): void {
    this.loop.start();
  }

  /** Para de consumir e espera as entregas em andamento. */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.loop.stop();
    await Promise.all(
      [...this.slots.values()].map(async (slot) => {
        await slot.resizing;
        await slot.consumer?.close();
      }),
    );
  }

  private async sync(): Promise<void> {
    const rows = await this.db.client.destination.findMany();
    await Promise.all(
      rows.map(async (row) => {
        const target: NamedTarget = { id: row.id, name: row.name, url: row.url, timeoutMs: row.timeoutMs, secrets: activeSecrets(this.box, row) };
        const slot = this.slots.get(row.id) ?? { target, consumer: null, prefetch: 0, resizing: null };
        slot.target = target; // URL, timeout e secret novos valem ja para a proxima entrega
        this.slots.set(row.id, slot);
        const state = await this.circuit.state(row.id);
        this.metrics.circuitState.set({ destination: row.name }, { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 }[state]);
        const wanted = await this.wantedPrefetch(row, state);
        this.adjust(slot, wanted);
      }),
    );
  }

  private adjust(slot: Slot, prefetch: number): void {
    if (slot.prefetch === prefetch || slot.resizing) return;
    slot.resizing = this.resize(slot, prefetch).finally(() => (slot.resizing = null));
  }

  private async wantedPrefetch(row: { id: string; status: string; orderingMode: string; concurrency: number }, state: CircuitState): Promise<number> {
    if (row.status !== 'ACTIVE' || state === 'OPEN') return 0;
    if (state === 'HALF_OPEN') return (await this.circuit.acquireProbe(row.id, this.options.probeTtlMs)) ? 1 : 0;
    return row.orderingMode === 'STRICT' ? 1 : row.concurrency;
  }

  /** Fora do laco principal: fechar espera entregas em voo, e um destino lento nao pode atrasar os demais. */
  private async resize(slot: Slot, prefetch: number): Promise<void> {
    try {
      const previous = slot.consumer;
      slot.consumer = null;
      slot.prefetch = prefetch;
      await previous?.close();
      if (prefetch > 0 && !this.stopping) slot.consumer = this.consume(slot, prefetch);
      this.logger.info({ destination: slot.target.name, prefetch }, prefetch ? 'consumindo fila do destino' : 'consumo do destino suspenso');
    } catch (err) {
      slot.prefetch = -1; // forca nova avaliacao no proximo ciclo
      this.logger.error({ err, destination: slot.target.name }, 'falha ao ajustar consumidor');
    }
  }

  private consume(slot: Slot, prefetch: number): Consumer {
    const queue = deliveryQueue(slot.target.id);
    // concurrency = prefetch: mensagem em buffer sem handler contaria tentativa ao fechar o canal.
    const consumer = this.connection.createConsumer({ queue, queueOptions: { passive: true }, qos: { prefetchCount: prefetch }, concurrency: prefetch }, async (message) => {
      const reference = parseReference(message);
      if (!reference) {
        this.logger.error({ queue }, 'mensagem sem referencia valida enviada para a DLQ');
        return ConsumerStatus.DROP;
      }
      if (this.stopping || slot.consumer !== consumer) return ConsumerStatus.NACK;
      return withLogContext({ messageId: reference.messageId, deliveryId: reference.deliveryId }, () => this.deliver.execute(slot.target, reference, () => this.adjust(slot, 0)));
    });
    consumer.on('error', (err: { code?: string }) => {
      // Destino recem-criado: o relay ainda nao declarou a fila. O cliente tenta de novo sozinho.
      if (err.code === 'NOT_FOUND') this.logger.debug({ queue }, 'fila ainda nao existe');
      else this.logger.warn({ err, queue }, 'consumidor com erro; o cliente reconecta');
    });
    return consumer;
  }
}
