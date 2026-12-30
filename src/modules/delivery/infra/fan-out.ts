import { Prisma, type Tx } from '../../../shared/db/database.js';
import { deliveryQueue } from '../../../shared/broker/names.js';
import { unprocessable } from '../../../shared/errors.js';
import { newId } from '../../../shared/ids.js';
import { newDispatchId, writeDeliveryOutbox, type DeliveryDispatch } from '../../outbox/infra/outbox-writer.js';
import { streamKeyFor, type OrderingMode } from '../domain/delivery.js';

export type Route = { destinationId: string; streamKey: string | null };

/**
 * Destinos assinantes. FOR KEY SHARE impede que o modo de ordenacao mude enquanto esta transacao numera
 * entregas (a troca usa FOR UPDATE), sem bloquear outras ingestoes.
 */
export async function resolveRoutes(tx: Tx, eventTypeId: string, orderingKey: string | null): Promise<Route[]> {
  const rows = await tx.$queryRaw<{ id: string; mode: OrderingMode }[]>`
    SELECT d.id, d.ordering_mode AS mode
      FROM subscriptions s JOIN destinations d ON d.id = s.destination_id
     WHERE s.event_type_id = ${eventTypeId}::uuid AND s.active
     ORDER BY d.id
       FOR KEY SHARE OF d`;
  return rows.map(({ id, mode }) => {
    const streamKey = streamKeyFor(mode, orderingKey);
    if (streamKey === undefined) throw unprocessable('chave-de-ordem-ausente', 'Informe partitionkey ou subject: ha destino com ordenacao por chave');
    return { destinationId: id, streamKey };
  });
}

type StreamRow = { id: string; destinationId: string; seq: bigint; inFlight: string | null };

/**
 * Cria uma entrega por destino. O upsert do stream trava a linha ate o commit: a numeracao segue a ordem
 * de confirmacao, o que uma sequence global nao garante.
 *
 * Cada mensagem toca no maximo um stream por destino e os trava em ordem de destino: todas as ingestoes
 * seguem a mesma ordem total, sem deadlock.
 */
export async function createDeliveries(tx: Tx, message: { id: string; traceparent: string | null }, routes: Route[]): Promise<void> {
  const ordered = routes.filter((r): r is { destinationId: string; streamKey: string } => r.streamKey !== null);
  const streams = new Map<string, StreamRow>();
  if (ordered.length) {
    const rows = await tx.$queryRaw<StreamRow[]>`
      INSERT INTO streams AS s (id, destination_id, ordering_key, last_seq)
      SELECT r.id, r.destination_id, r.ordering_key, 1
        FROM unnest(${ordered.map(() => newId())}::uuid[], ${ordered.map((r) => r.destinationId)}::uuid[], ${ordered.map((r) => r.streamKey)}::text[])
             AS r(id, destination_id, ordering_key)
       ORDER BY r.destination_id
      ON CONFLICT (destination_id, ordering_key) DO UPDATE SET last_seq = s.last_seq + 1
      RETURNING s.id, s.destination_id AS "destinationId", s.last_seq AS seq, s.in_flight_delivery_id AS "inFlight"`;
    for (const row of rows) streams.set(row.destinationId, row);
  }

  const dispatches: DeliveryDispatch[] = [];
  const occupied: { streamId: string; deliveryId: string }[] = [];
  const deliveries = routes.map(({ destinationId }) => {
    const id = newId();
    const stream = streams.get(destinationId);
    const free = !stream || stream.inFlight === null;
    const dispatchId = free ? newDispatchId() : null;
    if (dispatchId) dispatches.push({ id: dispatchId, deliveryId: id, routingKey: deliveryQueue(destinationId), traceparent: message.traceparent });
    if (stream && free) occupied.push({ streamId: stream.id, deliveryId: id });
    return Prisma.sql`(${id}::uuid, ${message.id}::uuid, ${destinationId}::uuid, ${stream?.id ?? null}::uuid, ${stream?.seq ?? null}::bigint, ${free ? 'PENDING' : 'WAITING'}, ${dispatchId}::uuid)`;
  });
  if (!deliveries.length) return;
  await tx.$executeRaw`INSERT INTO deliveries (id, message_id, destination_id, stream_id, seq, status, dispatch_id) VALUES ${Prisma.join(deliveries)}`;
  if (occupied.length) {
    await tx.$executeRaw`
      UPDATE streams s SET in_flight_delivery_id = o.delivery_id
        FROM unnest(${occupied.map((o) => o.streamId)}::uuid[], ${occupied.map((o) => o.deliveryId)}::uuid[]) AS o(stream_id, delivery_id)
       WHERE s.id = o.stream_id`;
  }
  await writeDeliveryOutbox(tx, dispatches);
}
