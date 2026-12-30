import type { Database } from '../../../shared/db/database.js';

export type OutboxItem = { id: string; routingKey: string; traceparent: string | null; deliveryId: string | null; messageId: string | null; chunkId: string | null; jobId: string | null };

export class OutboxStore {
  constructor(private readonly db: Database) {}

  /**
   * Reserva um lote e confirma ja: nenhum lock fica aberto durante a publicacao. Se o relay morrer,
   * o lease vence e outro publica de novo; o worker absorve a duplicata.
   */
  async claim(limit: number, leaseMs: number): Promise<OutboxItem[]> {
    const items = await this.db.client.$queryRaw<OutboxItem[]>`
      WITH c AS (
        UPDATE outbox SET claimed_until = now() + make_interval(secs => ${leaseMs}::int / 1000.0), attempts = attempts + 1
         WHERE id IN (
           SELECT id FROM outbox
            WHERE published_at IS NULL AND (claimed_until IS NULL OR claimed_until < now())
            ORDER BY id LIMIT ${limit}::int FOR UPDATE SKIP LOCKED)
        RETURNING id, routing_key, traceparent, delivery_id, job_chunk_id
      )
      SELECT c.id, c.routing_key AS "routingKey", c.traceparent, c.delivery_id AS "deliveryId", d.message_id AS "messageId",
             c.job_chunk_id AS "chunkId", k.job_id AS "jobId"
        FROM c LEFT JOIN deliveries d ON d.id = c.delivery_id LEFT JOIN job_chunks k ON k.id = c.job_chunk_id
       ORDER BY c.id`;
    return items;
  }

  async markPublished(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.db.tx(async (tx) => {
      await tx.$executeRaw`UPDATE outbox SET published_at = now(), last_error = NULL WHERE id = ANY(${ids}::uuid[])`;
      // So a partir de PENDING: o worker pode ter concluido antes desta linha, e o estado nao pode regredir.
      await tx.$executeRaw`UPDATE deliveries SET status = 'QUEUED', updated_at = now() WHERE dispatch_id = ANY(${ids}::uuid[]) AND status = 'PENDING'`;
    });
  }

  async release(failures: { id: string; error: string }[], retryInMs: number): Promise<void> {
    if (!failures.length) return;
    await this.db.client.$executeRaw`
      UPDATE outbox o SET claimed_until = now() + make_interval(secs => ${retryInMs}::int / 1000.0), last_error = left(f.error, 500)
        FROM unnest(${failures.map((f) => f.id)}::uuid[], ${failures.map((f) => f.error)}::text[]) AS f(id, error)
       WHERE o.id = f.id AND o.published_at IS NULL`;
  }

  /** Idade em segundos do item mais antigo ainda nao publicado, e quantos aguardam. */
  async backlog(): Promise<{ oldestSeconds: number; pending: number }> {
    const [row] = await this.db.client.$queryRaw<{ oldest: number; pending: number }[]>`
      SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::float8 AS oldest, count(*)::int AS pending FROM outbox WHERE published_at IS NULL`;
    return { oldestSeconds: row!.oldest, pending: row!.pending };
  }
}
