import { parseArgs } from 'node:util';
import { deliveryQueue } from '../shared/broker/names.js';
import { newDispatchId, writeDeliveryOutbox } from '../modules/outbox/infra/outbox-writer.js';
import { runCli } from './context.js';

/**
 * Reenvia ao broker o que ficou preso, para quando ele perdeu mensagens (volume perdido, purge).
 * Seguro repetir: o despacho antigo, se ainda existir, e descartado pelo worker.
 */
await runCli(async ({ db }) => {
  const { values } = parseArgs({ options: { 'older-than-minutes': { type: 'string', default: '60' }, 'dry-run': { type: 'boolean', default: false } } });
  const minutes = Number(values['older-than-minutes']);
  if (!Number.isInteger(minutes) || minutes < 0) throw new Error('Uso: node dist/cli/reconcile.js [--older-than-minutes 60] [--dry-run]');

  // A idade vem do proprio despacho (UUIDv7): entrega antiga despachada agora nao esta presa. O que ainda nao saiu do outbox e com o relay.
  const deliveries = await db.client.$queryRaw<{ id: string; dispatchId: string; destinationId: string; traceparent: string | null }[]>`
    SELECT d.id, d.dispatch_id AS "dispatchId", d.destination_id AS "destinationId", m.traceparent
      FROM deliveries d JOIN messages m ON m.id = d.message_id
     WHERE (d.status IN ('PENDING', 'QUEUED', 'RETRYING') OR (d.status = 'DELIVERING' AND d.lease_until < now()))
       AND uuid_extract_timestamp(d.dispatch_id) < now() - make_interval(mins => ${minutes}::int)
       AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.id = d.dispatch_id AND o.published_at IS NULL)
     ORDER BY d.id`;
  const chunks = await db.client.$queryRaw<{ id: string; dispatchId: string }[]>`
    SELECT c.id, c.dispatch_id AS "dispatchId" FROM job_chunks c
     WHERE c.status IN ('QUEUED', 'RETRYING') AND uuid_extract_timestamp(c.dispatch_id) < now() - make_interval(mins => ${minutes}::int)
       AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.id = c.dispatch_id AND o.published_at IS NULL)`;

  let requeued = 0;
  let released = 0;
  if (!values['dry-run']) {
    for (const d of deliveries) {
      requeued += await db.tx(async (tx) => {
        const dispatchId = newDispatchId();
        const updated = await tx.$executeRaw`
          UPDATE deliveries SET status = 'PENDING', dispatch_id = ${dispatchId}::uuid, updated_at = now()
           WHERE id = ${d.id}::uuid AND dispatch_id = ${d.dispatchId}::uuid AND (status IN ('PENDING', 'QUEUED', 'RETRYING') OR (status = 'DELIVERING' AND lease_until < now()))`;
        if (updated) await writeDeliveryOutbox(tx, [{ id: dispatchId, deliveryId: d.id, routingKey: deliveryQueue(d.destinationId), traceparent: d.traceparent }]);
        return updated;
      });
    }
    // Lote volta a esperar vez; o agendador libera com despacho novo.
    for (const c of chunks) released += await db.client.$executeRaw`UPDATE job_chunks SET status = 'PENDING', dispatch_id = NULL WHERE id = ${c.id}::uuid AND dispatch_id = ${c.dispatchId}::uuid AND status IN ('QUEUED', 'RETRYING')`;
  }
  process.stdout.write(`${JSON.stringify({ presas: { entregas: deliveries.length, lotes: chunks.length }, reenviadas: { entregas: requeued, lotes: released } })}\n`);
});
