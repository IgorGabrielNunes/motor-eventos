import { ConsumerStatus } from 'rabbitmq-client';
import { sleep } from '../../shared/async.js';
import type { CircuitBreaker } from '../../shared/circuit/circuit-breaker.js';
import type { Logger } from '../../shared/logger.js';
import type { Metrics } from '../observability/metrics.js';
import type { AttemptResult } from './domain/delivery.js';
import type { DeliveryAdapter, DeliveryTarget } from './domain/delivery-adapter.js';
import type { ClaimedDelivery, ClaimResult, DeliveryStore, Transition } from './infra/delivery-store.js';

export type BrokerMessage = { deliveryId: string; dispatchId: string; traceparent: string | null };
export type NamedTarget = DeliveryTarget & { name: string };

/** Espera antes de devolver sem tentativa: NACK volta na hora e, sem pausa, viraria laco quente. */
const NACK_PAUSE_MS = 500;

/**
 * Uma mensagem do broker do consumo ao retorno. O estado vai para o Postgres ANTES do ack:
 * morrer no meio custa no maximo uma entrega repetida, nunca uma perdida.
 */
export class DeliverMessage {
  constructor(
    private readonly store: DeliveryStore,
    private readonly adapter: DeliveryAdapter,
    private readonly circuit: CircuitBreaker,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly leaseMarginMs: number,
  ) {}

  /** `suspend` interrompe ja o consumo deste processo; esperar o proximo ciclo queimaria tentativas de toda a fila. */
  async execute(target: NamedTarget, message: BrokerMessage, suspend: () => void): Promise<ConsumerStatus> {
    let claim: ClaimResult;
    try {
      claim = await this.store.claim(message.deliveryId, message.dispatchId, this.leaseMarginMs);
    } catch (err) {
      this.logger.error({ err }, 'claim falhou; devolvendo sem consumir tentativa');
      await sleep(NACK_PAUSE_MS);
      return ConsumerStatus.NACK;
    }
    if (claim.kind === 'stale') return ConsumerStatus.ACK;
    if (claim.kind === 'busy') return ConsumerStatus.REQUEUE;
    if (claim.kind === 'paused') {
      await sleep(NACK_PAUSE_MS);
      return ConsumerStatus.NACK;
    }

    const { delivery } = claim;
    const result = await this.attempt(target, delivery, message.traceparent);
    this.metrics.deliveryAttempts.inc({ destination: target.name, outcome: result.outcome });
    this.metrics.deliveryDuration.observe({ destination: target.name }, result.durationMs / 1000);
    await this.updateCircuit(target, result, suspend);

    let transition: Transition | null;
    try {
      transition = await this.recordWithRetry(delivery, result);
    } catch (err) {
      // O lease vence sozinho e a entrega e retomada; o destino deduplica pelo webhook-id.
      this.logger.error({ err, outcome: result.outcome }, 'resultado da entrega nao foi gravado');
      return ConsumerStatus.REQUEUE;
    }
    const fields = { destination: target.name, attempt: delivery.attempt, outcome: result.outcome, httpStatus: result.httpStatus, durationMs: result.durationMs, reason: result.error };
    if (!transition) {
      this.logger.warn(fields, 'lease perdido durante a tentativa; outro worker assumiu');
      return ConsumerStatus.REQUEUE;
    }
    switch (transition.status) {
      case 'DELIVERED':
        this.metrics.deliveryLatency.observe({ destination: target.name }, (Date.now() - delivery.createdAt.getTime()) / 1000);
        this.logger.info(fields, 'entregue');
        return ConsumerStatus.ACK;
      case 'DEAD':
        this.metrics.deliveriesDead.inc({ destination: target.name });
        this.logger.error({ ...fields, streamBlocked: transition.streamBlocked }, 'entrega morta por falha permanente');
        return ConsumerStatus.DROP;
      default:
        this.logger.warn(fields, 'falha temporaria; nova tentativa agendada');
        return ConsumerStatus.REQUEUE;
    }
  }

  private attempt(target: NamedTarget, delivery: ClaimedDelivery, traceparent: string | null): Promise<AttemptResult> {
    if (delivery.data === null) {
      return Promise.resolve({ outcome: 'PERMANENT', startedAt: new Date(), durationMs: 0, error: 'payload ja removido pela retencao' });
    }
    return this.adapter.deliver(target, {
      deliveryId: delivery.id,
      messageId: delivery.messageId,
      orderingKey: delivery.orderingKey,
      sequence: delivery.seq,
      attempt: delivery.attempt,
      event: { ...delivery.envelope, data: delivery.data },
      traceparent,
    });
  }

  /** Falha permanente prova que o destino esta no ar, entao tambem fecha o circuito. */
  private async updateCircuit(target: NamedTarget, result: AttemptResult, suspend: () => void): Promise<void> {
    if (result.outcome !== 'TEMPORARY') return this.circuit.onSuccess(target.id);
    const circuit = await this.circuit.onFailure(target.id);
    if (circuit !== 'counting') suspend();
    if (circuit === 'opened') {
      this.metrics.circuitOpened.inc({ destination: target.name });
      this.logger.error({ destination: target.name, reason: result.error }, 'circuito aberto');
    }
  }

  private async recordWithRetry(delivery: ClaimedDelivery, result: AttemptResult): Promise<Transition | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.store.finish(delivery, result);
      } catch (err) {
        if (attempt >= 4) throw err;
        await sleep(250 * attempt);
      }
    }
  }
}
