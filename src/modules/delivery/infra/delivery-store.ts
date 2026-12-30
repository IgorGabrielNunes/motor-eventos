import { deliveryQueue } from '../../../shared/broker/names.js';
import type { Database, Tx } from '../../../shared/db/database.js';
import { newId } from '../../../shared/ids.js';
import { newDispatchId, writeDeliveryOutbox } from '../../outbox/infra/outbox-writer.js';
import { statusAfter, streamActionAfter, type AttemptResult, type DeliveryStatus, type OnDead } from '../domain/delivery.js';

export type ClaimedDelivery = {
  id: string;
  messageId: string;
  destinationId: string;
  streamId: string | null;
  seq: string | null;
  orderingKey: string | null;
  attempt: number;
  token: string;
  envelope: Record<string, unknown>;
  data: unknown;
  createdAt: Date;
};

export type ClaimResult =
  | { kind: 'claimed'; delivery: ClaimedDelivery }
  /** Ja concluida, ou mensagem de um despacho anterior: descartar. */
  | { kind: 'stale' }
  /** Outro worker tem lease valido. */
  | { kind: 'busy' }
  /** Destino pausado entre o consumo e o claim. */
  | { kind: 'paused' };

export type Transition = { status: DeliveryStatus; streamBlocked: boolean };

/**
 * Transicoes de entrega. Regra de travas: sempre o stream antes da entrega. Toda mudanca e um UPDATE
 * condicional ao estado anterior; zero linhas significa que outro ator chegou antes.
 */
export class DeliveryStore {
  constructor(protected readonly db: Database) {}

  async claim(deliveryId: string, dispatchId: string, leaseMarginMs: number): Promise<ClaimResult> {
    const token = newId();
    const rows = await this.db.client.$queryRaw<ClaimedDelivery[]>`
      WITH c AS (
        UPDATE deliveries d
           SET status = 'DELIVERING', attempts = d.attempts + 1, attempt_token = ${token}::uuid, updated_at = now(),
               lease_until = now() + make_interval(secs => (t.timeout_ms + ${leaseMarginMs}::int) / 1000.0)
          FROM destinations t
         WHERE d.id = ${deliveryId}::uuid AND d.dispatch_id = ${dispatchId}::uuid
           AND t.id = d.destination_id AND t.status = 'ACTIVE'
           AND (d.status IN ('PENDING', 'QUEUED', 'RETRYING') OR (d.status = 'DELIVERING' AND d.lease_until < now()))
        RETURNING d.id, d.message_id, d.destination_id, d.stream_id, d.seq, d.attempts, d.created_at
      )
      SELECT c.id, c.message_id AS "messageId", c.destination_id AS "destinationId", c.stream_id AS "streamId", c.seq::text AS seq, c.attempts AS attempt,
             c.created_at AS "createdAt", ${token} AS token, s.ordering_key AS "orderingKey", m.envelope, m.data
        FROM c JOIN messages m ON m.id = c.message_id LEFT JOIN streams s ON s.id = c.stream_id`;
    if (rows[0]) return { kind: 'claimed', delivery: rows[0] };

    const [current] = await this.db.client.$queryRaw<{ status: DeliveryStatus; sameDispatch: boolean; paused: boolean }[]>`
      SELECT d.status, d.dispatch_id = ${dispatchId}::uuid AS "sameDispatch", t.status = 'PAUSED' AS paused
        FROM deliveries d JOIN destinations t ON t.id = d.destination_id WHERE d.id = ${deliveryId}::uuid`;
    if (!current?.sameDispatch) return { kind: 'stale' };
    if (current.status === 'DELIVERING') return { kind: 'busy' };
    if (['PENDING', 'QUEUED', 'RETRYING'].includes(current.status)) return current.paused ? { kind: 'paused' } : { kind: 'busy' };
    return { kind: 'stale' };
  }

  /** Grava a tentativa e o novo estado. `null` = lease perdido; a tentativa fica no historico mesmo assim. */
  async finish(delivery: Pick<ClaimedDelivery, 'id' | 'streamId' | 'token' | 'attempt'>, result: AttemptResult): Promise<Transition | null> {
    const status = statusAfter(result.outcome);
    return this.db.tx(async (tx) => {
      if (status !== 'RETRYING') await this.lockStream(tx, delivery.streamId);
      const final = status !== 'RETRYING';
      const updated = await tx.$queryRaw<{ destinationId: string }[]>`
        UPDATE deliveries
           SET status = ${status}, lease_until = NULL, attempt_token = NULL, last_error = ${result.error ?? null}, updated_at = now(),
               completed_at = CASE WHEN ${final} THEN now() END
         WHERE id = ${delivery.id}::uuid AND status = 'DELIVERING' AND attempt_token = ${delivery.token}::uuid
        RETURNING destination_id AS "destinationId"`;
      await tx.deliveryAttempt.create({
        data: {
          id: newId(),
          deliveryId: delivery.id,
          number: delivery.attempt,
          outcome: result.outcome,
          startedAt: result.startedAt,
          durationMs: result.durationMs,
          httpStatus: result.httpStatus ?? null,
          error: result.error ?? null,
          responseSnippet: result.responseSnippet ?? null,
        },
      });
      if (!updated[0]) return null;
      return { status, streamBlocked: await this.settleStream(tx, delivery, updated[0].destinationId, status) };
    });
  }

  /** Mensagem que o broker desistiu de entregar. */
  async markDead(deliveryId: string, dispatchId: string, reason: string): Promise<(Transition & { destination: string }) | 'stale' | 'busy'> {
    return this.db.tx(async (tx) => {
      const [target] = await tx.$queryRaw<{ streamId: string | null; destinationId: string; destination: string }[]>`
        SELECT d.stream_id AS "streamId", d.destination_id AS "destinationId", t.name AS destination
          FROM deliveries d JOIN destinations t ON t.id = d.destination_id WHERE d.id = ${deliveryId}::uuid`;
      if (!target) return 'stale';
      await this.lockStream(tx, target.streamId);
      const updated = await tx.$executeRaw`
        UPDATE deliveries
           SET status = 'DEAD', lease_until = NULL, attempt_token = NULL, updated_at = now(), completed_at = now(),
               last_error = concat_ws(' | ', ${reason}::text, last_error)
         WHERE id = ${deliveryId}::uuid AND dispatch_id = ${dispatchId}::uuid
           AND (status IN ('PENDING', 'QUEUED', 'RETRYING') OR (status = 'DELIVERING' AND lease_until < now()))`;
      if (updated) {
        return { status: 'DEAD', destination: target.destination, streamBlocked: await this.settleStream(tx, { id: deliveryId, streamId: target.streamId }, target.destinationId, 'DEAD') };
      }
      const [current] = await tx.$queryRaw<{ busy: boolean }[]>`
        SELECT status = 'DELIVERING' AND dispatch_id = ${dispatchId}::uuid AS busy FROM deliveries WHERE id = ${deliveryId}::uuid`;
      return current?.busy ? 'busy' : 'stale';
    });
  }

  protected async lockStream(tx: Tx, streamId: string | null): Promise<void> {
    if (streamId) await tx.$queryRaw`SELECT 1 FROM streams WHERE id = ${streamId}::uuid FOR UPDATE`;
  }

  /** Avanca ou bloqueia o stream depois de um estado final. Exige o lock do stream. Devolve se ficou bloqueado. */
  protected async settleStream(tx: Tx, delivery: { id: string; streamId: string | null }, destinationId: string, status: DeliveryStatus): Promise<boolean> {
    if (!delivery.streamId) return false;
    const [context] = await tx.$queryRaw<{ onDead: OnDead; occupies: boolean }[]>`
      SELECT t.on_dead AS "onDead", s.in_flight_delivery_id = ${delivery.id}::uuid AS occupies
        FROM streams s JOIN destinations t ON t.id = s.destination_id WHERE s.id = ${delivery.streamId}::uuid`;
    const action = streamActionAfter(status, context!.onDead);
    if (action === 'none') return false;
    if (!context!.occupies) {
      // Entrega que ainda esperava a vez foi cancelada ou pulada: so registra a lacuna.
      if (action === 'advance-with-gap') await tx.$executeRaw`UPDATE streams SET gap_count = gap_count + 1 WHERE id = ${delivery.streamId}::uuid`;
      return false;
    }
    if (action === 'block') {
      await tx.$executeRaw`UPDATE streams SET blocked_at = now() WHERE id = ${delivery.streamId}::uuid`;
      return true;
    }
    await this.promoteNext(tx, delivery.streamId, destinationId, action === 'advance-with-gap' ? 1 : 0);
    return false;
  }

  /** A menor WAITING ocupa o stream e ganha outbox; sem proxima, o stream fica livre. */
  protected async promoteNext(tx: Tx, streamId: string, destinationId: string, gap: number): Promise<void> {
    const dispatchId = newDispatchId();
    const [next] = await tx.$queryRaw<{ id: string; traceparent: string | null }[]>`
      UPDATE deliveries d SET status = 'PENDING', dispatch_id = ${dispatchId}::uuid, updated_at = now()
        FROM messages m
       WHERE m.id = d.message_id AND d.status = 'WAITING'
         AND d.id = (SELECT id FROM deliveries WHERE stream_id = ${streamId}::uuid AND status = 'WAITING' ORDER BY seq LIMIT 1)
      RETURNING d.id, m.traceparent`;
    await tx.$executeRaw`
      UPDATE streams SET in_flight_delivery_id = ${next?.id ?? null}::uuid, blocked_at = NULL, gap_count = gap_count + ${gap}::int WHERE id = ${streamId}::uuid`;
    if (next) await writeDeliveryOutbox(tx, [{ id: dispatchId, deliveryId: next.id, routingKey: deliveryQueue(destinationId), traceparent: next.traceparent }]);
  }
}
