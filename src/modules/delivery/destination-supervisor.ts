import { ConsumerStatus, type AsyncMessage, type Connection } from 'rabbitmq-client';
import { Loop } from '../../shared/async.js';
import { AdjustableConsumer } from '../../shared/broker/adjustable-consumer.js';
import { deliveryQueue } from '../../shared/broker/names.js';
import type { CircuitBreaker, CircuitState } from '../../shared/circuit/circuit-breaker.js';
import type { SecretBox } from '../../shared/crypto/secret-box.js';
import type { Database } from '../../shared/db/database.js';
import { isUuid } from '../../shared/ids.js';
import { withLogContext, type Logger } from '../../shared/logger.js';
import { activeSecrets } from '../catalog/catalog.service.js';
import { CIRCUIT_GAUGE, type Metrics } from '../observability/metrics.js';
import { inSpan, SpanKind } from '../../shared/tracing.js';
import type { DeliverMessage, NamedTarget } from './deliver-message.js';

type Slot = { target: NamedTarget; consumer: AdjustableConsumer };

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
    await this.loop.stop();
    await Promise.all([...this.slots.values()].map((slot) => slot.consumer.close()));
  }

  private async sync(): Promise<void> {
    const rows = await this.db.client.destination.findMany();
    await Promise.all(
      rows.map(async (row) => {
        const target: NamedTarget = { id: row.id, name: row.name, url: row.url, timeoutMs: row.timeoutMs, secrets: activeSecrets(this.box, row) };
        const slot = this.slots.get(row.id) ?? this.createSlot(target);
        slot.target = target; // URL, timeout e secret novos valem ja para a proxima entrega
        const state = await this.circuit.state(row.id);
        this.metrics.circuitState.set({ destination: row.name }, CIRCUIT_GAUGE[state]);
        slot.consumer.adjust(await this.wantedPrefetch(row, state));
      }),
    );
  }

  private createSlot(target: NamedTarget): Slot {
    const slot: Slot = {
      target,
      consumer: new AdjustableConsumer(this.connection, deliveryQueue(target.id), target.name, (message, suspend) => this.handle(slot, message, suspend), this.logger),
    };
    this.slots.set(target.id, slot);
    return slot;
  }

  private async wantedPrefetch(row: { id: string; status: string; orderingMode: string; concurrency: number }, state: CircuitState): Promise<number> {
    if (row.status !== 'ACTIVE' || state === 'OPEN') return 0;
    if (state === 'HALF_OPEN') return (await this.circuit.acquireProbe(row.id, this.options.probeTtlMs)) ? 1 : 0;
    return row.orderingMode === 'STRICT' ? 1 : row.concurrency;
  }

  private handle(slot: Slot, message: AsyncMessage, suspend: () => void): Promise<ConsumerStatus> {
    const reference = parseReference(message);
    if (!reference) {
      this.logger.error({ queue: message.routingKey }, 'mensagem sem referencia valida enviada para a DLQ');
      return Promise.resolve(ConsumerStatus.DROP);
    }
    const ids = { messageId: reference.messageId, deliveryId: reference.deliveryId };
    const attributes = { 'messaging.system': 'rabbitmq', 'motor.destination': slot.target.name, 'motor.message.id': ids.messageId, 'motor.delivery.id': ids.deliveryId };
    return withLogContext(ids, () => inSpan('entregar', { kind: SpanKind.CONSUMER, parent: reference.traceparent, attributes }, () => this.deliver.execute(slot.target, reference, suspend)));
  }
}
