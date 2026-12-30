import { Loop } from '../../shared/async.js';
import type { Database, Tx } from '../../shared/db/database.js';
import type { Logger } from '../../shared/logger.js';

const INTERVAL_MS = 3_600_000;
const BATCH = 1_000;

/** Limpeza periodica. Um advisory lock evita trabalho repetido entre replicas; lotes pequenos evitam lock longo. */
export class Retention {
  private readonly loop: Loop;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly options: { payloadDays: number; outboxDays: number },
  ) {
    this.loop = new Loop(INTERVAL_MS, async (signal) => void (await this.run(signal)), (err) => logger.error({ err }, 'falha na retencao'));
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  async run(signal?: AbortSignal): Promise<{ payloads: number; outbox: number; discards: number; chunks: number }> {
    const { payloadDays, outboxDays } = this.options;
    const totals = {
      // Entrega DEAD que bloqueia um stream ainda precisa do payload: o replay e o que libera a fila.
      payloads: await this.drain(
        (tx) => tx.$executeRaw`
          UPDATE messages SET data = NULL, payload_purged_at = now() WHERE id IN (
            SELECT m.id FROM messages m
             WHERE m.payload_purged_at IS NULL AND m.created_at < now() - make_interval(days => ${payloadDays}::int)
               AND NOT EXISTS (SELECT 1 FROM deliveries d LEFT JOIN streams s ON s.id = d.stream_id
                                WHERE d.message_id = m.id AND (d.status IN ('WAITING', 'PENDING', 'QUEUED', 'DELIVERING', 'RETRYING') OR s.in_flight_delivery_id = d.id))
             ORDER BY m.created_at LIMIT ${BATCH}::int FOR UPDATE OF m SKIP LOCKED)`,
        signal,
      ),
      outbox: await this.drain(
        (tx) => tx.$executeRaw`
          DELETE FROM outbox WHERE id IN (
            SELECT id FROM outbox WHERE published_at < now() - make_interval(days => ${outboxDays}::int) LIMIT ${BATCH}::int FOR UPDATE SKIP LOCKED)`,
        signal,
      ),
      // Job FAILED guarda a area temporaria para o retry-failed; passado o prazo, manda o executor limpar.
      discards: await this.drain(
        (tx) => tx.$executeRaw`
          INSERT INTO job_chunks (id, job_id, number)
          SELECT uuidv7(), j.id, -2 FROM jobs j JOIN job_definitions d ON d.id = j.definition_id
           WHERE j.status = 'FAILED' AND d.mode = 'CHUNKED' AND j.finished_at < now() - make_interval(days => ${payloadDays}::int)
             AND NOT EXISTS (SELECT 1 FROM job_chunks c WHERE c.job_id = j.id AND c.number = -2)
           LIMIT ${BATCH}::int
          ON CONFLICT (job_id, number) DO NOTHING`,
        signal,
      ),
      chunks: await this.drain(
        (tx) => tx.$executeRaw`
          DELETE FROM job_chunks WHERE id IN (
            SELECT c.id FROM jobs j JOIN job_chunks c ON c.job_id = j.id
             WHERE j.status IN ('COMPLETED', 'CANCELLED') AND j.finished_at < now() - make_interval(days => ${payloadDays}::int) LIMIT ${BATCH}::int)`,
        signal,
      ),
    };
    if (Object.values(totals).some(Boolean)) this.logger.info(totals, 'retencao aplicada');
    return totals;
  }

  private async drain(step: (tx: Tx) => Promise<number>, signal?: AbortSignal): Promise<number> {
    let total = 0;
    while (!signal?.aborted) {
      const affected = await this.db.tx(async (tx) => {
        const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('motor.retention')) AS acquired`;
        return lock!.acquired ? step(tx) : 0;
      });
      total += affected;
      if (affected < BATCH) break;
    }
    return total;
  }
}
