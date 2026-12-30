import { deliveryQueue } from '../../../shared/broker/names.js';
import { Prisma, type Tx } from '../../../shared/db/database.js';
import { conflict, notFound } from '../../../shared/errors.js';
import { audit } from '../../audit/audit.js';
import { newDispatchId, writeDeliveryOutbox } from '../../outbox/infra/outbox-writer.js';
import type { DeliveryStatus } from '../domain/delivery.js';
import { DeliveryStore } from './delivery-store.js';

/** `ownerId` null = administrador. Os demais so alcancam entregas das proprias mensagens. */
export type Operator = { name: string; ownerId: string | null };
export type ReplayFilter = { destinationId?: string | null; eventType?: string | null; status?: ReplayableStatus | null; from?: Date | null; to?: Date | null };
export type ReplayableStatus = 'DEAD' | 'DELIVERED' | 'CANCELLED' | 'SKIPPED';

type Target = { id: string; status: DeliveryStatus; streamId: string | null; seq: string | null; destinationId: string; clientId: string; purged: boolean; traceparent: string | null };

/** Intervencoes de operador. Cada uma e uma transacao com auditoria, sob o mesmo lock de stream das entregas. */
export class DeliveryOperations extends DeliveryStore {
  private async target(tx: Tx, id: string, operator: Operator): Promise<Target> {
    const read = (lock: Prisma.Sql) => tx.$queryRaw<Target[]>`
      SELECT d.id, d.status, d.stream_id AS "streamId", d.seq::text AS seq, d.destination_id AS "destinationId", m.client_id AS "clientId", m.data IS NULL AS purged, m.traceparent
        FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.id = ${id}::uuid ${lock}`;
    const [found] = await read(Prisma.empty);
    if (!found || (operator.ownerId && found.clientId !== operator.ownerId)) throw notFound('Entrega');
    await this.lockStream(tx, found.streamId); // sempre o stream antes da entrega
    const [locked] = await read(Prisma.sql`FOR UPDATE OF d`);
    return locked!;
  }

  /** Reenvia com o mesmo webhook-id: um destino que ja processou deduplica. O historico de tentativas e mantido. */
  replay(operator: Operator, id: string, allowOutOfOrder = false): Promise<void> {
    return this.db.tx(async (tx) => {
      const target = await this.target(tx, id, operator);
      if (!['DEAD', 'DELIVERED', 'CANCELLED', 'SKIPPED'].includes(target.status)) throw conflict('estado-invalido', 'A entrega ainda esta em andamento', { deliveryStatus: target.status });
      if (target.purged) throw conflict('payload-removido', 'O payload ja foi removido pela retencao; publique o evento de novo');
      const waits = target.streamId ? await this.takeStream(tx, target, allowOutOfOrder) : false;
      const dispatchId = waits ? null : newDispatchId();
      await tx.$executeRaw`
        UPDATE deliveries SET status = ${waits ? 'WAITING' : 'PENDING'}, dispatch_id = ${dispatchId}::uuid, last_error = NULL, completed_at = NULL, updated_at = now() WHERE id = ${id}::uuid`;
      if (dispatchId) await writeDeliveryOutbox(tx, [{ id: dispatchId, deliveryId: id, routingKey: deliveryQueue(target.destinationId), traceparent: target.traceparent }]);
      await audit(tx, { actor: operator.name, action: 'delivery.replay', targetType: 'delivery', targetId: id, before: { status: target.status }, after: { allowOutOfOrder } });
    });
  }

  /** Ocupa o stream para a entrega. true = ele esta ocupado, e ela entra na espera pela posicao original. */
  private async takeStream(tx: Tx, target: Target, allowOutOfOrder: boolean): Promise<boolean> {
    const [stream] = await tx.$queryRaw<{ inFlight: string | null; overtaken: boolean }[]>`
      SELECT s.in_flight_delivery_id AS "inFlight",
             EXISTS (SELECT 1 FROM deliveries d WHERE d.stream_id = s.id AND d.seq > ${target.seq}::bigint AND d.status <> 'WAITING') AS overtaken
        FROM streams s WHERE s.id = ${target.streamId}::uuid`;
    if (stream!.overtaken && !allowOutOfOrder) {
      throw conflict('fora-de-ordem', 'Entregas mais novas da mesma chave ja sairam; use allowOutOfOrder para reenviar assim mesmo');
    }
    if (stream!.inFlight && stream!.inFlight !== target.id) return true;
    await tx.$executeRaw`UPDATE streams SET in_flight_delivery_id = ${target.id}::uuid, blocked_at = NULL WHERE id = ${target.streamId}::uuid`;
    return false;
  }

  /** Desiste de uma entrega morta ou que esta falhando e libera a sequencia, registrando a lacuna. */
  skip(operator: Operator, id: string, reason: string): Promise<void> {
    return this.close(operator, id, 'SKIPPED', ['DEAD', 'RETRYING', 'WAITING', 'PENDING', 'QUEUED'], reason);
  }

  cancel(operator: Operator, id: string): Promise<void> {
    return this.close(operator, id, 'CANCELLED', ['RETRYING', 'WAITING', 'PENDING', 'QUEUED'], 'cancelada por operador');
  }

  private close(operator: Operator, id: string, status: 'SKIPPED' | 'CANCELLED', from: DeliveryStatus[], reason: string): Promise<void> {
    return this.db.tx(async (tx) => {
      const target = await this.target(tx, id, operator);
      if (!from.includes(target.status)) {
        const detail = target.status === 'DELIVERING' ? 'A entrega esta sendo feita agora; aguarde o resultado' : 'A entrega ja terminou';
        throw conflict('estado-invalido', detail, { deliveryStatus: target.status });
      }
      await tx.$executeRaw`
        UPDATE deliveries SET status = ${status}, dispatch_id = NULL, lease_until = NULL, attempt_token = NULL, updated_at = now(), completed_at = now(),
               last_error = concat_ws(' | ', ${reason}::text, last_error) WHERE id = ${id}::uuid`;
      // DEAD em destino com on_dead=SKIP ja soltou o stream e contou a lacuna.
      const alreadyPassed = target.status === 'DEAD' && target.streamId !== null && !(await this.occupies(tx, target));
      if (!alreadyPassed) await this.settleStream(tx, target, target.destinationId, status);
      await audit(tx, { actor: operator.name, action: `delivery.${status === 'SKIPPED' ? 'skip' : 'cancel'}`, targetType: 'delivery', targetId: id, before: { status: target.status }, after: { status, reason } });
    });
  }

  private async occupies(tx: Tx, target: Target): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ occupies: boolean }[]>`SELECT in_flight_delivery_id IS NOT DISTINCT FROM ${target.id}::uuid AS occupies FROM streams WHERE id = ${target.streamId}::uuid`;
    return row!.occupies;
  }

  /** Mais antigas primeiro, para que o reenvio em massa respeite a sequencia de cada chave. */
  async findReplayable(operator: Operator, filter: ReplayFilter, limit: number): Promise<{ ids: string[]; matched: number }> {
    const where = Prisma.sql`
      d.status = ${filter.status ?? 'DEAD'}
      ${filter.destinationId ? Prisma.sql`AND d.destination_id = ${filter.destinationId}::uuid` : Prisma.empty}
      ${filter.eventType ? Prisma.sql`AND m.type = ${filter.eventType}` : Prisma.empty}
      ${filter.from ? Prisma.sql`AND d.created_at >= ${filter.from}` : Prisma.empty}
      ${filter.to ? Prisma.sql`AND d.created_at < ${filter.to}` : Prisma.empty}
      ${operator.ownerId ? Prisma.sql`AND m.client_id = ${operator.ownerId}::uuid` : Prisma.empty}`;
    const [count] = await this.db.client.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE ${where}`;
    const rows = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT d.id FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE ${where} ORDER BY d.id LIMIT ${limit}::int`;
    return { ids: rows.map((r) => r.id), matched: count!.n };
  }
}
