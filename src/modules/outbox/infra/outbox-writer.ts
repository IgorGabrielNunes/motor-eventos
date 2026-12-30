import type { Tx } from '../../../shared/db/database.js';
import { newId } from '../../../shared/ids.js';

export type DeliveryDispatch = { id: string; deliveryId: string; routingKey: string; traceparent: string | null };

export const newDispatchId = newId;

/** Unica forma de mandar uma entrega ao broker. Recebe a transacao da mudanca de estado que a originou. */
export async function writeDeliveryOutbox(tx: Tx, dispatches: DeliveryDispatch[]): Promise<void> {
  if (!dispatches.length) return;
  await tx.$executeRaw`
    INSERT INTO outbox (id, delivery_id, routing_key, traceparent)
    SELECT * FROM unnest(${dispatches.map((d) => d.id)}::uuid[], ${dispatches.map((d) => d.deliveryId)}::uuid[],
                         ${dispatches.map((d) => d.routingKey)}::text[], ${dispatches.map((d) => d.traceparent)}::text[])`;
}
