import { ConsumerStatus, type AsyncMessage, type Connection, type Consumer } from 'rabbitmq-client';
import { sleep } from '../../shared/async.js';
import { DLQ_DELIVERIES } from '../../shared/broker/names.js';
import { withLogContext, type Logger } from '../../shared/logger.js';
import type { Metrics } from '../observability/metrics.js';
import { parseReference } from './destination-supervisor.js';
import type { DeliveryStore } from './infra/delivery-store.js';

/** Motivo dado pelo broker, traduzido para quem vai operar. */
export function deadReason(message: AsyncMessage): string {
  const death = (message.headers?.['x-death'] as { reason?: string }[] | undefined)?.[0]?.reason ?? 'desconhecido';
  return death === 'delivery_limit' ? 'tentativas esgotadas' : `descartada pelo broker (${death})`;
}

/** Leva para o Postgres o que o broker desistiu de entregar. So da ack depois de gravado. */
export class DeadLetterConsumer {
  private consumer: Consumer | undefined;

  constructor(
    private readonly connection: Connection,
    private readonly store: DeliveryStore,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
  ) {}

  start(): void {
    this.consumer = this.connection.createConsumer({ queue: DLQ_DELIVERIES, queueOptions: { passive: true }, qos: { prefetchCount: 20 }, concurrency: 20 }, (message) => this.handle(message));
    this.consumer.on('error', (err: { code?: string }) => {
      if (err.code !== 'NOT_FOUND') this.logger.warn({ err }, 'consumidor da DLQ com erro; o cliente reconecta');
    });
  }

  async stop(): Promise<void> {
    await this.consumer?.close();
  }

  private async handle(message: AsyncMessage): Promise<ConsumerStatus> {
    const reference = parseReference(message);
    if (!reference) {
      this.logger.error({ routingKey: message.routingKey }, 'dead-letter sem referencia valida descartada');
      return ConsumerStatus.ACK;
    }
    return withLogContext({ messageId: reference.messageId, deliveryId: reference.deliveryId }, async () => {
      try {
        const reason = deadReason(message);
        const outcome = await this.store.markDead(reference.deliveryId, reference.dispatchId, reason);
        // Falha permanente: o worker ja gravou DEAD antes do DROP. Despacho antigo: houve replay.
        if (outcome === 'stale') return ConsumerStatus.ACK;
        if (outcome !== 'busy') {
          this.metrics.deliveriesDead.inc({ destination: outcome.destination });
          this.logger.error({ reason, streamBlocked: outcome.streamBlocked }, 'entrega morta');
          return ConsumerStatus.ACK;
        }
      } catch (err) {
        this.logger.error({ err }, 'dead-letter nao gravada; mantida na fila');
      }
      await sleep(1_000);
      return ConsumerStatus.NACK;
    });
  }
}
