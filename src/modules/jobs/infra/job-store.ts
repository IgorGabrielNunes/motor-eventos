import { Prisma, type Database, type Tx } from '../../../shared/db/database.js';
import { newId } from '../../../shared/ids.js';
import { hashOf, type CloudEvent } from '../../ingestion/domain/event.js';
import type { MessageStore } from '../../ingestion/infra/message-store.js';
import { EVENT_BY_STATUS, kindOf, nextStep, PLAN, type ChunkKind, type ChunkStatus, type JobMode, type JobSnapshot, type JobStatus } from '../domain/job.js';

/** Cliente interno criado na migration; produtor dos eventos `motor.*`. */
export const SYSTEM_CLIENT_ID = '00000000-0000-7000-8000-000000000001';

export type LockedJob = {
  id: string;
  clientId: string;
  definitionId: string;
  definition: string;
  version: number;
  mode: JobMode;
  status: JobStatus;
  resumeStatus: JobStatus | null;
  holdsKey: boolean;
  concurrencyKey: string | null;
  total: number;
  done: number;
  failed: number;
  finishes: number;
  traceparent: string | null;
};
export type FinishedJob = { id: string; definition: string; status: 'COMPLETED' | 'FAILED' | 'CANCELLED'; error: string | null };

export type ChunkWork = {
  id: string;
  jobId: string;
  number: number;
  kind: ChunkKind;
  mode: JobMode;
  token: string;
  attempt: number;
  params: unknown;
  jobParams: unknown;
  totalChunks: number;
  definition: string;
  version: number;
  timeoutMs: number;
  handler: string | null;
  destinationId: string | null;
};
/** `stale`: ja concluido, despacho antigo ou em execucao com lease valido. Em todos os casos a mensagem nao serve mais. */
export type ChunkClaim = { kind: 'claimed'; work: ChunkWork } | { kind: 'stale' };
export type ChunkRef = Pick<ChunkWork, 'id' | 'jobId' | 'number' | 'token'>;
export type PlanPage = { chunks: unknown[]; nextCursor: unknown };

/** Execucoes ASYNC/LOCAL perdidas que o motor repete sozinho antes de desistir. */
export const MAX_AUTOMATIC_RETRIES = 5;
/**
 * Com o executor fora do ar o lote volta a esperar vez sem gastar o limite do broker. Este teto encerra o caso
 * em que e o proprio lote que derruba o executor; com espera maxima de 5 min no circuito, da cerca de 4 h.
 */
export const MAX_ATTEMPTS = 50;

/**
 * Estado dos jobs. Toda mudanca passa por `change`, que trava a linha do job e aplica os passos seguintes na
 * mesma transacao: contadores, `finalize` unico e evento de termino saem dessa exclusao.
 */
export class JobStore {
  constructor(
    private readonly db: Database,
    private readonly messages: MessageStore,
    /** Chamado depois do commit. */
    private readonly onFinished: (job: FinishedJob) => void = () => undefined,
  ) {}

  /** `fn` devolve null quando a condicao esperada nao valia mais; nada e alterado. null = job inexistente ou recusado. */
  async change<T>(jobId: string, fn: (tx: Tx, job: LockedJob) => Promise<T | null>): Promise<T | null> {
    const finished: FinishedJob[] = [];
    const result = await this.db.tx(async (tx) => {
      finished.length = 0;
      return this.changeIn(tx, jobId, fn, finished);
    });
    finished.forEach(this.onFinished);
    return result;
  }

  async changeIn<T>(tx: Tx, jobId: string, fn: (tx: Tx, job: LockedJob) => Promise<T | null>, finished: FinishedJob[]): Promise<T | null> {
    const job = await this.lock(tx, jobId);
    if (!job) return null;
    const value = await fn(tx, job);
    if (value !== null) await this.settle(tx, jobId, finished);
    return value;
  }

  notifyFinished(finished: FinishedJob[]): void {
    finished.forEach(this.onFinished);
  }

  private async lock(tx: Tx, jobId: string): Promise<LockedJob | undefined> {
    const [job] = await tx.$queryRaw<LockedJob[]>`
      SELECT j.id, j.client_id AS "clientId", j.definition_id AS "definitionId", d.name AS definition, d.version, d.mode, j.status, j.resume_status AS "resumeStatus",
             j.holds_key AS "holdsKey", j.concurrency_key AS "concurrencyKey", j.total_chunks AS total, j.done_chunks AS done, j.failed_chunks AS failed, j.finishes, j.traceparent
        FROM jobs j JOIN job_definitions d ON d.id = j.definition_id
       WHERE j.id = ${jobId}::uuid FOR UPDATE OF j`;
    return job;
  }

  private async settle(tx: Tx, jobId: string, finished: FinishedJob[]): Promise<void> {
    for (;;) {
      const job = (await this.lock(tx, jobId))!;
      const step = nextStep(await this.snapshot(tx, job));
      if (!step) return;
      if (step.kind === 'finish') {
        finished.push(await this.finish(tx, job, step.status));
        return;
      }
      if (step.kind === 'enter') {
        await tx.$executeRaw`UPDATE jobs SET status = ${step.status} WHERE id = ${jobId}::uuid AND status = ${job.status}`;
        if (step.addChunk !== undefined) await this.addChunk(tx, jobId, step.addChunk);
      } else {
        await this.addChunk(tx, jobId, step.number);
        return;
      }
    }
  }

  private async snapshot(tx: Tx, job: LockedJob): Promise<JobSnapshot> {
    const [row] = await tx.$queryRaw<{ inFlight: number; touched: boolean; plan: ChunkStatus | null; finalize: ChunkStatus | null; discard: ChunkStatus | null }[]>`
      SELECT (SELECT count(*)::int FROM job_chunks WHERE job_id = ${job.id}::uuid AND status IN ('QUEUED', 'RUNNING', 'RETRYING')) AS "inFlight",
             EXISTS (SELECT 1 FROM job_chunks WHERE job_id = ${job.id}::uuid AND number IN (0, 1) AND attempts > 0) AS touched,
             (SELECT status FROM job_chunks WHERE job_id = ${job.id}::uuid AND number = 0) AS plan,
             (SELECT status FROM job_chunks WHERE job_id = ${job.id}::uuid AND number = -1) AS finalize,
             (SELECT status FROM job_chunks WHERE job_id = ${job.id}::uuid AND number = -2) AS discard`;
    return { status: job.status, mode: job.mode, total: job.total, done: job.done, failed: job.failed, ...row! };
  }

  private async addChunk(tx: Tx, jobId: string, number: number): Promise<void> {
    await tx.$executeRaw`INSERT INTO job_chunks (id, job_id, number) VALUES (${newId()}::uuid, ${jobId}::uuid, ${number}::int) ON CONFLICT (job_id, number) DO NOTHING`;
  }

  /** Estado final e evento na mesma transacao: quem escuta `motor.job.*` nunca ve um sem o outro. */
  private async finish(tx: Tx, job: LockedJob, status: FinishedJob['status']): Promise<FinishedJob> {
    const [broken] =
      status === 'COMPLETED'
        ? []
        : await tx.$queryRaw<{ number: number; error: string | null }[]>`
            SELECT number, error FROM job_chunks WHERE job_id = ${job.id}::uuid AND status IN ('FAILED', 'LOST') ORDER BY finished_at LIMIT 1`;
    const error = broken ? `${broken.number > 0 ? `lote ${broken.number}` : kindOf(broken.number)}: ${broken.error ?? 'falhou'}` : null;
    const finishes = job.finishes + 1;
    await tx.$executeRaw`
      UPDATE jobs SET status = ${status}, holds_key = false, finished_at = now(), error = ${error}, finishes = ${finishes}::int WHERE id = ${job.id}::uuid AND status = ${job.status}`;

    if (status === 'CANCELLED') await tx.$executeRaw`UPDATE job_chunks SET status = 'CANCELLED', finished_at = now() WHERE job_id = ${job.id}::uuid AND status = 'PENDING'`;

    const type = EVENT_BY_STATUS[status];
    const event = {
      specversion: '1.0',
      id: `${job.id}:${finishes}`,
      type,
      dataversion: '1',
      source: 'motor',
      subject: `job/${job.id}`,
      ...(job.concurrencyKey ? { partitionkey: job.concurrencyKey } : {}),
      time: new Date().toISOString(),
      data: {
        jobId: job.id,
        definition: job.definition,
        version: job.version,
        status,
        concurrencyKey: job.concurrencyKey,
        totalChunks: job.total,
        doneChunks: job.done,
        failedChunks: job.failed,
        error,
      },
    } as unknown as CloudEvent; // o indice de extensoes do schema nao aceita objeto literal com `data`
    const eventType = await this.messages.findEventType(type, '1');
    if (!eventType) throw new Error(`tipo interno ${type} ausente: a migration de jobs nao foi aplicada`);
    await this.messages.saveIn(tx, { clientId: SYSTEM_CLIENT_ID, idempotencyKey: event.id, payloadHash: hashOf(event), eventTypeId: eventType.id, event, traceparent: job.traceparent });
    return { id: job.id, definition: job.definition, status, error };
  }

  /**
   * Admite o job: passa a ocupar a concurrencyKey e entra na fase em que parou (primeira vez ou retry-failed).
   * Se outra replica admitiu um job da mesma chave, o indice unico recusa.
   */
  admit(jobId: string): Promise<true | null> {
    return this.change(jobId, async (tx, job) => {
      if (job.status !== 'PENDING') return null;
      const first = job.mode === 'CHUNKED' ? PLAN : 1;
      await tx.$executeRaw`
        UPDATE jobs SET holds_key = true, status = ${job.mode === 'CHUNKED' ? 'PLANNING' : 'RUNNING'}, started_at = COALESCE(started_at, now()),
               total_chunks = CASE WHEN ${first}::int = 1 THEN 1 ELSE total_chunks END
         WHERE id = ${jobId}::uuid`;
      await this.addChunk(tx, jobId, first);
      return true;
    });
  }

  /** Pede o cancelamento. O que esta em execucao termina; o passo seguinte decide se ha descarte. */
  async requestCancel(tx: Tx, jobId: string): Promise<void> {
    await tx.$executeRaw`UPDATE jobs SET status = 'CANCELLING', resume_status = NULL WHERE id = ${jobId}::uuid`;
    await this.parkQueued(tx, jobId);
  }

  /** Tira do broker o que ainda nao comecou: a mensagem em fila perde o dispatch_id e e descartada ao chegar. */
  async parkQueued(tx: Tx, jobId: string): Promise<void> {
    await tx.$executeRaw`UPDATE job_chunks SET status = 'PENDING', dispatch_id = NULL WHERE job_id = ${jobId}::uuid AND status IN ('QUEUED', 'RETRYING')`;
  }

  /**
   * ASYNC em RUNNING nunca e retomado por aqui: a rotina pode estar viva no executor mesmo que este processo
   * tenha morrido antes de registrar o 202. O prazo de heartbeat decide.
   *
   * Lote em execucao com lease valido tambem devolve `stale`. Recolocar na fila gastaria uma tentativa do broker
   * a cada volta, e a morte de um processo em lote longo falharia o job; `markLost` recupera quando o lease vence.
   */
  async claim(chunkId: string, dispatchId: string, lease: { marginMs: number; localMs: number }): Promise<ChunkClaim> {
    const token = newId();
    const rows = await this.db.client.$queryRaw<(Omit<ChunkWork, 'kind' | 'token'>)[]>`
      UPDATE job_chunks c
         SET status = 'RUNNING', attempts = c.attempts + 1, attempt_token = ${token}::uuid, started_at = now(), finished_at = NULL, heartbeat_at = NULL, progress = NULL,
             lease_until = now() + make_interval(secs => (CASE WHEN d.mode = 'LOCAL' THEN ${lease.localMs}::int ELSE d.chunk_timeout_ms + ${lease.marginMs}::int END) / 1000.0)
        FROM jobs j JOIN job_definitions d ON d.id = j.definition_id
       WHERE c.id = ${chunkId}::uuid AND c.dispatch_id = ${dispatchId}::uuid AND j.id = c.job_id
         AND (c.status IN ('QUEUED', 'RETRYING') OR (c.status = 'RUNNING' AND d.mode = 'CHUNKED' AND c.lease_until < now()))
      RETURNING c.id, c.job_id AS "jobId", c.number, d.mode, c.attempts AS attempt, c.params, j.params AS "jobParams", j.total_chunks AS "totalChunks", d.name AS definition, d.version,
                d.chunk_timeout_ms AS "timeoutMs", d.handler, d.destination_id AS "destinationId"`;
    if (rows[0]) return { kind: 'claimed', work: { ...rows[0], kind: kindOf(rows[0].number), token } };
    return { kind: 'stale' };
  }

  private async closeChunk(tx: Tx, chunk: Pick<ChunkRef, 'id' | 'token'>, status: 'DONE' | 'FAILED', error: string | null): Promise<boolean> {
    // O token fica gravado: `complete` repetido por perda de resposta e reconhecido em vez de virar conflito.
    const updated = await tx.$executeRaw`
      UPDATE job_chunks SET status = ${status}, lease_until = NULL, finished_at = now(), error = ${error}, progress = CASE WHEN ${status} = 'DONE' THEN 100 ELSE progress END
       WHERE id = ${chunk.id}::uuid AND status = 'RUNNING' AND attempt_token = ${chunk.token}::uuid`;
    return updated === 1;
  }

  /** `null` = lease perdido ou token antigo. */
  complete(chunk: ChunkRef, result: object | null): Promise<true | null> {
    return this.change(chunk.jobId, async (tx) => {
      if (!(await this.closeChunk(tx, chunk, 'DONE', null))) return null;
      const isWork = chunk.number > 0;
      await tx.$executeRaw`
        UPDATE jobs SET done_chunks = done_chunks + ${isWork ? 1 : 0}::int, result = COALESCE(${result ? JSON.stringify(result) : null}::jsonb, result) WHERE id = ${chunk.jobId}::uuid`;
      return true;
    });
  }

  /** Uma pagina do plano: lotes novos e, se houver cursor, o proprio plano volta a esperar vez. */
  savePlanPage(chunk: ChunkRef, page: PlanPage): Promise<true | null> {
    return this.change(chunk.jobId, async (tx, job) => {
      const done = page.nextCursor === null;
      const updated = done
        ? await this.closeChunk(tx, chunk, 'DONE', null)
        : (await tx.$executeRaw`
            UPDATE job_chunks SET status = 'PENDING', dispatch_id = NULL, lease_until = NULL, error = NULL, params = ${JSON.stringify({ cursor: page.nextCursor })}::jsonb
             WHERE id = ${chunk.id}::uuid AND status = 'RUNNING' AND attempt_token = ${chunk.token}::uuid`) === 1;
      if (!updated) return null;
      if (page.chunks.length) {
        await tx.$executeRaw`
          INSERT INTO job_chunks (id, job_id, number, params)
          SELECT uuidv7(), ${job.id}::uuid, ${job.total}::int + p.position::int, p.params
            FROM jsonb_array_elements(${JSON.stringify(page.chunks)}::jsonb) WITH ORDINALITY AS p(params, position)`;
        await tx.$executeRaw`UPDATE jobs SET total_chunks = total_chunks + ${page.chunks.length}::int WHERE id = ${job.id}::uuid`;
      }
      return true;
    });
  }

  /** Falha definitiva. Os irmaos ainda na fila voltam a PENDING: o job nao vai concluir, entao nao gasta mais o executor. */
  fail(chunk: ChunkRef, error: string): Promise<true | null> {
    return this.change(chunk.jobId, async (tx) => {
      if (!(await this.closeChunk(tx, chunk, 'FAILED', error))) return null;
      await this.countFailure(tx, chunk);
      return true;
    });
  }

  private async countFailure(tx: Tx, chunk: Pick<ChunkRef, 'jobId' | 'number'>): Promise<void> {
    if (chunk.number > 0) await tx.$executeRaw`UPDATE jobs SET failed_chunks = failed_chunks + 1 WHERE id = ${chunk.jobId}::uuid`;
    await this.parkQueued(tx, chunk.jobId);
  }

  /** O broker desistiu do lote (delivery-limit). false = despacho antigo, ou em execucao: ai quem decide e o lease. */
  async failFromBroker(chunkId: string, jobId: string, dispatchId: string, reason: string): Promise<boolean> {
    const result = await this.change(jobId, async (tx) => {
      const [row] = await tx.$queryRaw<{ number: number }[]>`
        UPDATE job_chunks SET status = 'FAILED', lease_until = NULL, finished_at = now(), error = concat_ws(' | ', ${reason}::text, error)
         WHERE id = ${chunkId}::uuid AND dispatch_id = ${dispatchId}::uuid AND status IN ('QUEUED', 'RETRYING')
        RETURNING number`;
      if (!row) return null;
      await this.countFailure(tx, { jobId, number: row.number });
      return true;
    });
    return result === true;
  }

  /** Falha temporaria: o broker reentrega a mesma mensagem com atraso. */
  async retryLater(chunk: ChunkRef, error: string): Promise<boolean> {
    const updated = await this.db.client.$executeRaw`
      UPDATE job_chunks SET status = 'RETRYING', lease_until = NULL, error = ${error} WHERE id = ${chunk.id}::uuid AND status = 'RUNNING' AND attempt_token = ${chunk.token}::uuid`;
    return updated === 1;
  }

  /** Devolve a vez sem contar no broker: a proxima liberacao gera uma mensagem nova. */
  async park(chunk: ChunkRef, error: string | null): Promise<boolean> {
    const result = await this.change(chunk.jobId, async (tx) => {
      const updated = await tx.$executeRaw`
        UPDATE job_chunks SET status = 'PENDING', dispatch_id = NULL, lease_until = NULL, error = ${error} WHERE id = ${chunk.id}::uuid AND status = 'RUNNING' AND attempt_token = ${chunk.token}::uuid`;
      return updated === 1 ? true : null;
    });
    return result === true;
  }

  /** O executor aceitou (ou pode ter aceitado) a rotina ASYNC: dai em diante so callbacks mexem no lote. */
  async markStarted(chunk: ChunkRef, note: string | null): Promise<void> {
    await this.db.client.$executeRaw`
      UPDATE job_chunks SET lease_until = NULL, heartbeat_at = COALESCE(heartbeat_at, now()), error = ${note}
       WHERE id = ${chunk.id}::uuid AND status = 'RUNNING' AND attempt_token = ${chunk.token}::uuid`;
  }

  /** null = token antigo. Avisa o executor quando ha cancelamento pedido. */
  async heartbeat(jobId: string, number: number, token: string, progress: number | null): Promise<{ cancelRequested: boolean } | null> {
    const [row] = await this.db.client.$queryRaw<{ cancelRequested: boolean }[]>`
      UPDATE job_chunks c SET heartbeat_at = now(), progress = COALESCE(${progress}::float8, c.progress)
        FROM jobs j
       WHERE j.id = c.job_id AND c.job_id = ${jobId}::uuid AND c.number = ${number}::int AND c.status = 'RUNNING' AND c.attempt_token = ${token}::uuid
      RETURNING j.status = 'CANCELLING' AS "cancelRequested"`;
    return row ?? null;
  }

  /** Renova o lease de um handler LOCAL; `false` = pare, por cancelamento ou por ter perdido o lote. */
  async renewLocal(chunk: ChunkRef, leaseMs: number, progress: number | null): Promise<boolean> {
    const updated = await this.db.client.$executeRaw`
      UPDATE job_chunks c SET lease_until = now() + make_interval(secs => ${leaseMs}::int / 1000.0), progress = COALESCE(${progress}::float8, c.progress)
        FROM jobs j
       WHERE j.id = c.job_id AND c.id = ${chunk.id}::uuid AND c.status = 'RUNNING' AND c.attempt_token = ${chunk.token}::uuid AND j.status <> 'CANCELLING'`;
    return updated === 1;
  }

  /** Execucoes sem sinal de vida: ASYNC sem heartbeat no prazo; nos demais modos, processo morto com o lote na mao. */
  async findLost(): Promise<{ id: string; jobId: string }[]> {
    return this.db.client.$queryRaw`
      SELECT c.id, c.job_id AS "jobId"
        FROM job_chunks c JOIN jobs j ON j.id = c.job_id JOIN job_definitions d ON d.id = j.definition_id
       WHERE c.status = 'RUNNING' AND ${LOST_CONDITION}
       LIMIT 100`;
  }

  /**
   * CHUNKED e idempotente por contrato e LOCAL e calculo puro: repetem. ASYNC so repete com `retryOnLost`,
   * porque a rotina ainda pode estar rodando no ERP.
   */
  markLost(chunkId: string, jobId: string): Promise<{ definition: string; mode: JobMode; retried: boolean } | null> {
    return this.change(jobId, async (tx, job) => {
      const [chunk] = await tx.$queryRaw<{ retry: boolean; number: number }[]>`
        SELECT c.number, CASE d.mode WHEN 'CHUNKED' THEN c.attempts < ${MAX_ATTEMPTS}::int
                                     WHEN 'LOCAL' THEN c.attempts < ${MAX_AUTOMATIC_RETRIES}::int AND j.status = 'RUNNING'
                                     ELSE d.retry_on_lost AND c.attempts < ${MAX_AUTOMATIC_RETRIES}::int AND j.status = 'RUNNING' END AS retry
          FROM job_chunks c JOIN jobs j ON j.id = c.job_id JOIN job_definitions d ON d.id = j.definition_id
         WHERE c.id = ${chunkId}::uuid AND c.status = 'RUNNING' AND ${LOST_CONDITION} FOR UPDATE OF c`;
      if (!chunk) return null;
      if (chunk.retry) {
        await tx.$executeRaw`
          UPDATE job_chunks SET status = 'PENDING', dispatch_id = NULL, attempt_token = NULL, lease_until = NULL, heartbeat_at = NULL, error = 'execucao anterior perdida; repetida' WHERE id = ${chunkId}::uuid`;
      } else {
        const reason = job.mode === 'ASYNC' ? 'sem heartbeat no prazo' : 'execucao perdida repetidas vezes';
        await tx.$executeRaw`UPDATE job_chunks SET status = 'LOST', lease_until = NULL, finished_at = now(), error = ${reason} WHERE id = ${chunkId}::uuid`;
        await this.countFailure(tx, { jobId, number: chunk.number });
      }
      return { definition: job.definition, mode: job.mode, retried: chunk.retry };
    });
  }
}

const LOST_CONDITION = Prisma.sql`
  CASE WHEN d.mode = 'ASYNC' THEN COALESCE(c.heartbeat_at, c.lease_until) + make_interval(secs => d.heartbeat_timeout_ms / 1000.0) < now()
       ELSE c.lease_until < now() END`;
