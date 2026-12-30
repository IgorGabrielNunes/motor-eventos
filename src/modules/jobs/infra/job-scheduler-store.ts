import { jobQueue } from '../../../shared/broker/names.js';
import type { Database } from '../../../shared/db/database.js';
import { adjustLoad, isWindowOpen, releasableRange, shareSlots, type JobStatus } from '../domain/job.js';

type Candidate = {
  id: string;
  status: JobStatus;
  definition: string;
  max: number;
  inFlight: number;
  traceparent: string | null;
  start: string | null;
  end: string | null;
  timeZone: string;
};

/** Admissao e liberacao gradual. Seguro com varias replicas: cada executor e liberado sob lock da propria linha. */
export class JobSchedulerStore {
  constructor(
    private readonly db: Database,
    private readonly localConcurrency: number,
  ) {}

  /** Proximo job de cada chave livre, em ordem de criacao. Quem so pode rodar depois nao segura a fila. */
  async admissible(now = new Date()): Promise<string[]> {
    const windows = await this.db.client.jobDefinition.findMany({ where: { windowStart: { not: null } }, select: { id: true, windowStart: true, windowEnd: true, windowTimeZone: true } });
    const closed = windows.filter((w) => !isWindowOpen({ start: w.windowStart, end: w.windowEnd, timeZone: w.windowTimeZone }, now)).map((w) => w.id);
    const rows = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM (
        SELECT DISTINCT ON (COALESCE(j.concurrency_key, j.id::text)) j.id
          FROM jobs j
         WHERE j.status = 'PENDING' AND (j.run_after IS NULL OR j.run_after <= now()) AND j.definition_id <> ALL(${closed}::uuid[])
           AND NOT EXISTS (SELECT 1 FROM jobs h WHERE h.holds_key AND h.concurrency_key = j.concurrency_key)
         ORDER BY COALESCE(j.concurrency_key, j.id::text), j.id) a
       ORDER BY id LIMIT 100`;
    return rows.map((r) => r.id);
  }

  /** Executores com job aberto ou descarte pendente; `null` representa o grupo LOCAL. */
  async activeExecutors(): Promise<(string | null)[]> {
    const rows = await this.db.client.$queryRaw<{ id: string | null }[]>`
      SELECT DISTINCT d.destination_id AS id
        FROM jobs j JOIN job_definitions d ON d.id = j.definition_id
       WHERE j.status IN ('PLANNING', 'RUNNING', 'FINALIZING', 'CANCELLING')
          OR j.id IN (SELECT job_id FROM job_chunks WHERE number = -2 AND status = 'PENDING')`;
    return rows.map((r) => r.id);
  }

  /**
   * Coloca lotes na fila ate o limite do job e do executor. O lock do executor torna a contagem exata; os jobs
   * sao travados com SKIP LOCKED porque quem os segura esta mudando de estado, e a liberacao roda de novo em seguida.
   */
  async release(destinationId: string | null, now = new Date()): Promise<number> {
    return this.db.tx(async (tx) => {
      let limit = this.localConcurrency;
      if (destinationId) {
        const [executor] = await tx.$queryRaw<{ limit: number }[]>`
          SELECT e.current_limit AS limit FROM job_executors e JOIN destinations t ON t.id = e.destination_id
           WHERE e.destination_id = ${destinationId}::uuid AND t.status = 'ACTIVE' FOR UPDATE OF e`;
        if (!executor) return 0;
        limit = executor.limit;
      } else {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('motor.jobs.local'))::text`;
      }
      const jobs = await tx.$queryRaw<Candidate[]>`
        SELECT j.id, j.status, d.name AS definition, d.max_concurrency AS max, j.traceparent, d.window_start AS start, d.window_end AS end, d.window_time_zone AS "timeZone",
               (SELECT count(*)::int FROM job_chunks c WHERE c.job_id = j.id AND c.status IN ('QUEUED', 'RUNNING', 'RETRYING')) AS "inFlight"
          FROM jobs j JOIN job_definitions d ON d.id = j.definition_id
         WHERE d.destination_id IS NOT DISTINCT FROM ${destinationId}::uuid AND j.failed_chunks = 0 AND j.status IN ('PLANNING', 'RUNNING', 'FINALIZING')
            OR d.destination_id IS NOT DISTINCT FROM ${destinationId}::uuid AND j.status = 'CANCELLING'
            OR d.destination_id IS NOT DISTINCT FROM ${destinationId}::uuid AND j.status = 'FAILED' AND j.id IN (SELECT job_id FROM job_chunks WHERE number = -2 AND status = 'PENDING')
         ORDER BY j.id
           FOR NO KEY UPDATE OF j SKIP LOCKED`;

      // Conta tambem os lotes de jobs pausados, travados ou ja falhos que ainda ocupam o executor.
      const [usage] = await tx.$queryRaw<{ total: number }[]>`
        SELECT count(*)::int AS total FROM job_chunks c JOIN jobs j ON j.id = c.job_id JOIN job_definitions d ON d.id = j.definition_id
         WHERE c.status IN ('QUEUED', 'RUNNING', 'RETRYING') AND d.destination_id IS NOT DISTINCT FROM ${destinationId}::uuid`;
      let free = limit - usage!.total;

      let released = 0;
      const candidates = jobs.flatMap((job) => {
        const range = releasableRange(job.status, isWindowOpen(job, now));
        return range ? [{ job, range }] : [];
      });
      // Um job pode ter menos lotes prontos do que slots; o que sobra volta para os demais.
      while (free > 0 && candidates.length) {
        const shares = shareSlots(candidates.map(({ job }) => ({ id: job.id, inFlight: job.inFlight, max: job.max })), free);
        if (!shares.size) break;
        for (const [id, count] of shares) {
          const index = candidates.findIndex((c) => c.job.id === id);
          const { job, range } = candidates[index]!;
          const queued = await tx.$executeRaw`
            WITH r AS (
              UPDATE job_chunks SET status = 'QUEUED', dispatch_id = uuidv7()
               WHERE id IN (SELECT id FROM job_chunks WHERE job_id = ${id}::uuid AND status = 'PENDING' AND number BETWEEN ${range.min}::int AND ${range.max}::int
                             ORDER BY number LIMIT ${count}::int FOR UPDATE)
              RETURNING id, dispatch_id)
            INSERT INTO outbox (id, job_chunk_id, routing_key, traceparent) SELECT dispatch_id, id, ${jobQueue(job.definition)}, ${job.traceparent} FROM r`;
          job.inFlight += queued;
          free -= queued;
          released += queued;
          if (queued < count) candidates.splice(index, 1);
        }
      }
      return released;
    });
  }

  /** Ajusta o limite do executor pelo que ele acabou de responder. Devolve o limite novo, se mudou. */
  async adjust(destinationId: string, signal: 'overloaded' | 'success'): Promise<number | null> {
    return this.db.tx(async (tx) => {
      const [load] = await tx.$queryRaw<{ max: number; current: number; streak: number }[]>`
        SELECT max_concurrency AS max, current_limit AS current, success_streak AS streak FROM job_executors
         WHERE destination_id = ${destinationId}::uuid AND (${signal} = 'overloaded' OR current_limit < max_concurrency) FOR UPDATE`;
      if (!load) return null;
      const next = adjustLoad(load, signal);
      await tx.$executeRaw`UPDATE job_executors SET current_limit = ${next.current}::int, success_streak = ${next.streak}::int WHERE destination_id = ${destinationId}::uuid`;
      return next.current === load.current ? null : next.current;
    });
  }
}
