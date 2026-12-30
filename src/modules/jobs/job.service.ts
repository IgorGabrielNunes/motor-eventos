import { z } from 'zod';
import { conflict, forbidden, notFound, unprocessable, badRequest } from '../../shared/errors.js';
import type { Database, Prisma, Tx } from '../../shared/db/database.js';
import { isUuid, newId } from '../../shared/ids.js';
import type { Logger } from '../../shared/logger.js';
import { audit } from '../audit/audit.js';
import { canRunJob, isAdmin, type Principal } from '../auth/domain/principal.js';
import { NAME, parseInput } from '../catalog/catalog.service.js';
import type { SchemaValidator } from '../catalog/schema-validator.js';
import { hashOf, hasUnstorableText, idempotencyKeySchema } from '../ingestion/domain/event.js';
import { maskedSnippet } from '../../shared/egress/outcome.js';
import { DISCARD, estimateEnd, isTimeZone, percentOf, TERMINAL, type JobMode, type JobStatus } from './domain/job.js';
import type { FinishedJob, JobStore, LockedJob } from './infra/job-store.js';
import { LOCAL_HANDLERS } from './local/handlers.js';

const MAX_PARAMS_BYTES = 64 * 1024;
const hour = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');

const definitionInput = z
  .object({
    name: NAME,
    mode: z.enum(['CHUNKED', 'ASYNC', 'LOCAL']),
    destinationId: z.uuid().optional(),
    handler: z.string().optional(),
    executorClientId: z.uuid().optional(),
    paramsSchema: z.record(z.string(), z.unknown()),
    maxConcurrency: z.number().int().min(1).max(100).default(2),
    /** Limite somado de todos os jobs no mesmo executor. Omitido: mantem o atual. */
    executorMaxConcurrency: z.number().int().min(1).max(100).optional(),
    chunkTimeoutMs: z.number().int().min(100).max(300_000).default(60_000),
    heartbeatTimeoutMs: z.number().int().min(100).max(86_400_000).default(300_000),
    retryOnLost: z.boolean().default(false),
    window: z.object({ start: hour, end: hour, timeZone: z.string().refine(isTimeZone, 'fuso desconhecido').default('America/Sao_Paulo') }).optional(),
    concurrencyPolicy: z.enum(['QUEUE', 'REJECT', 'REPLACE']).default('QUEUE'),
  })
  .superRefine((d, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (d.mode === 'LOCAL') {
      if (!d.handler || !Object.hasOwn(LOCAL_HANDLERS, d.handler)) issue('handler', `handler LOCAL inexistente; disponiveis: ${Object.keys(LOCAL_HANDLERS).join(', ')}`);
      if (d.destinationId || d.executorClientId) issue('mode', 'LOCAL nao usa destino nem cliente executor');
      return;
    }
    if (!d.destinationId) issue('destinationId', 'obrigatorio: sistema que executa o job');
    if (d.handler) issue('handler', 'somente no modo LOCAL');
    if (d.mode === 'ASYNC' && !d.executorClientId) issue('executorClientId', 'obrigatorio no modo ASYNC: cliente que chama os callbacks');
  });

const startInput = z.object({
  definition: z.string(),
  /** Padrao: a maior versao ativa. */
  version: z.number().int().positive().optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  concurrencyKey: z.string().min(1).max(255).optional(),
  runAfter: z.iso.datetime({ offset: true }).optional(),
});
const token = z.uuid();
const progress = z.number().min(0).max(100);
export const heartbeatInput = z.object({ attemptToken: token, progress: progress.optional() });
export const completeInput = z.object({ attemptToken: token, result: z.record(z.string(), z.unknown()).optional() });
export const failInput = z.object({ attemptToken: token, error: z.string().min(1).max(2_000) });
export { startInput };

export type JobDefinitionInput = z.input<typeof definitionInput>;
export type StartJobInput = z.input<typeof startInput>;

export type JobView = {
  jobId: string;
  definition: string;
  version: number;
  mode: JobMode;
  status: JobStatus;
  percent: number;
  chunks: { total: number; done: number; failed: number };
  concurrencyKey: string | null;
  runAfter: Date | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  estimatedEndAt: Date | null;
  error: string | null;
  result: unknown;
  url: string;
};

type ViewRow = Omit<JobView, 'percent' | 'chunks' | 'estimatedEndAt' | 'url'> & { total: number; done: number; failed: number; reported: number | null };

export function toView({ total, done, failed, reported, ...job }: ViewRow, now = new Date()): JobView {
  const base = { status: job.status, mode: job.mode, total, done, reported, startedAt: job.startedAt };
  return { ...job, percent: percentOf(base), chunks: { total, done, failed }, estimatedEndAt: estimateEnd(base, now), url: `/v1/jobs/${job.jobId}` };
}

export type JobControl = 'cancel' | 'pause' | 'resume' | 'retry-failed';

/** Casos de uso de jobs para REST e GraphQL. So grava estado: quem admite e libera e o job-worker. */
export class JobService {
  constructor(
    private readonly db: Database,
    private readonly store: JobStore,
    private readonly schemas: SchemaValidator,
    private readonly logger: Logger,
    private readonly traceparent: () => string | null,
  ) {}

  /** Publica a proxima versao da definicao. Jobs ja criados seguem na versao em que nasceram. */
  async registerDefinition(actor: string, raw: JobDefinitionInput) {
    const { window, executorMaxConcurrency, ...input } = parseInput(definitionInput, raw);
    const problem = this.schemas.schemaProblem(input.paramsSchema);
    if (problem) throw unprocessable('schema-invalido', `JSON Schema invalido: ${problem}`);
    return this.db.tx(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`job-definition:${input.name}`}, 0))::text`;
      if (input.destinationId) await this.registerExecutor(tx, input.destinationId, executorMaxConcurrency);
      if (input.executorClientId) {
        const client = await tx.client.findUnique({ where: { id: input.executorClientId } });
        if (!client || client.status !== 'ACTIVE') throw notFound('Cliente executor');
        if (!client.scopes.includes('jobs:callback')) throw unprocessable('executor-sem-escopo', 'O cliente executor precisa do escopo jobs:callback');
      }
      const last = await tx.jobDefinition.findFirst({ where: { name: input.name }, orderBy: { version: 'desc' }, select: { version: true } });
      const row = await tx.jobDefinition.create({
        data: {
          id: newId(),
          ...input,
          version: (last?.version ?? 0) + 1,
          paramsSchema: input.paramsSchema as Prisma.InputJsonValue,
          ...(window ? { windowStart: window.start, windowEnd: window.end, windowTimeZone: window.timeZone } : {}),
        },
      });
      await audit(tx, { actor, action: 'jobDefinition.register', targetType: 'jobDefinition', targetId: row.id, after: row });
      return row;
    });
  }

  private async registerExecutor(tx: Tx, destinationId: string, max: number | undefined): Promise<void> {
    if (!(await tx.destination.findUnique({ where: { id: destinationId }, select: { id: true } }))) throw notFound('Destino');
    await tx.$executeRaw`
      INSERT INTO job_executors AS e (destination_id, max_concurrency, current_limit) VALUES (${destinationId}::uuid, ${max ?? 2}::int, ${max ?? 2}::int)
      ON CONFLICT (destination_id) DO UPDATE SET max_concurrency = COALESCE(${max ?? null}::int, e.max_concurrency),
        current_limit = CASE WHEN ${max ?? null}::int IS NULL THEN e.current_limit ELSE ${max ?? null}::int END, success_streak = 0`;
  }

  async start(principal: Principal, rawKey: unknown, raw: unknown): Promise<{ job: JobView; replayed: boolean }> {
    const key = idempotencyKeySchema.safeParse(rawKey);
    if (!key.success) throw badRequest('Idempotency-Key obrigatoria: de 1 a 255 caracteres ASCII visiveis, sem espaco');
    const input = parseInput(startInput, raw);
    if (!canRunJob(principal, input.definition)) throw forbidden(`Cliente nao pode iniciar ${input.definition}`);
    const json = JSON.stringify(input);
    if (Buffer.byteLength(json) > MAX_PARAMS_BYTES) throw unprocessable('parametros-grandes', 'Parametros acima de 64 KB: envie uma referencia, nao os dados');
    if (hasUnstorableText(json)) throw unprocessable('texto-invalido', 'Os parametros contem caractere NUL ou Unicode invalido');
    const definition = await this.db.client.jobDefinition.findFirst({
      where: { name: input.definition, status: 'ACTIVE', ...(input.version ? { version: input.version } : {}) },
      orderBy: { version: 'desc' },
    });
    if (!definition) throw unprocessable('definicao-desconhecida', `Definicao de job ${input.definition} nao cadastrada ou inativa`);
    const issues = this.schemas.validate(definition.id, definition.paramsSchema as object, input.params);
    if (issues.length) throw unprocessable('contrato-violado', 'params nao atende ao contrato do job', { errors: issues });

    const id = newId();
    const paramsHash = hashOf(input);
    const finished: FinishedJob[] = [];
    const row = await this.db.tx(async (tx) => {
      finished.length = 0;
      // Serializa quem disputa a chave: sem isto dois REJECT simultaneos passariam os dois.
      if (input.concurrencyKey) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`job-key:${input.concurrencyKey}`}, 0))::text`;
      const inserted = await tx.$executeRaw`
        INSERT INTO jobs (id, definition_id, client_id, idempotency_key, params_hash, concurrency_key, params, run_after, traceparent)
        VALUES (${id}::uuid, ${definition.id}::uuid, ${principal.clientId}::uuid, ${key.data}, ${paramsHash}, ${input.concurrencyKey ?? null}, ${JSON.stringify(input.params)}::jsonb,
                ${input.runAfter ?? null}::timestamptz, ${this.traceparent()})
        ON CONFLICT (client_id, idempotency_key) DO NOTHING`;
      if (!inserted) return tx.job.findUniqueOrThrow({ where: { clientId_idempotencyKey: { clientId: principal.clientId, idempotencyKey: key.data } }, select: { id: true, paramsHash: true } });
      if (input.concurrencyKey) await this.applyPolicy(tx, definition.concurrencyPolicy, { id, key: input.concurrencyKey, definition: definition.name }, finished);
      return { id, paramsHash };
    });
    this.store.notifyFinished(finished);
    const replayed = row.id !== id;
    if (replayed && row.paramsHash !== paramsHash) throw conflict('idempotencia-conflitante', 'Idempotency-Key ja usada com outro conteudo', { jobId: row.id });
    this.logger.info({ jobId: row.id, definition: definition.name, version: definition.version, replayed }, 'job aceito');
    return { job: await this.view(row.id), replayed };
  }

  /** QUEUE nao precisa de nada aqui: a admissao so escolhe o mais antigo de cada chave livre. */
  private async applyPolicy(tx: Tx, policy: string, job: { id: string; key: string; definition: string }, finished: FinishedJob[]): Promise<void> {
    if (policy === 'QUEUE') return;
    const others = await tx.$queryRaw<{ id: string; definition: string }[]>`
      SELECT j.id, d.name AS definition FROM jobs j JOIN job_definitions d ON d.id = j.definition_id
       WHERE j.concurrency_key = ${job.key} AND j.id <> ${job.id}::uuid AND j.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') ORDER BY j.id`;
    if (policy === 'REJECT') {
      if (others[0]) throw conflict('job-ativo-na-chave', `Ja existe job ativo para ${job.key}`, { jobId: others[0].id });
      return;
    }
    // Job de outra definicao com a mesma chave nao e substituido, so aguardado: o cliente pode nao ter permissao sobre ela.
    for (const other of others.filter((o) => o.definition === job.definition)) {
      await this.store.changeIn(
        tx,
        other.id,
        async (_, locked) => {
          if (!isCancellable(locked)) return null; // ja ativando ou encerrado: o novo espera a vez
          await this.store.requestCancel(tx, other.id);
          return true;
        },
        finished,
      );
    }
  }

  async get(principal: Principal, id: string): Promise<JobView> {
    await this.owned(principal, id);
    return this.view(id);
  }

  /** Job alheio responde como inexistente, para nao confirmar o id. */
  private async owned(principal: Principal, id: string): Promise<void> {
    const job = isUuid(id) ? await this.db.client.job.findUnique({ where: { id }, select: { clientId: true } }) : null;
    if (!job || (job.clientId !== principal.clientId && !isAdmin(principal))) throw notFound('Job');
  }

  async views(ids: readonly string[]): Promise<Map<string, JobView>> {
    const rows = await this.db.client.$queryRaw<ViewRow[]>`
      SELECT j.id AS "jobId", d.name AS definition, d.version, d.mode, j.status, j.total_chunks AS total, j.done_chunks AS done, j.failed_chunks AS failed,
             CASE WHEN d.mode <> 'CHUNKED' THEN (SELECT progress FROM job_chunks WHERE job_id = j.id AND number = 1) END AS reported,
             j.concurrency_key AS "concurrencyKey", j.run_after AS "runAfter", j.created_at AS "createdAt", j.started_at AS "startedAt", j.finished_at AS "finishedAt", j.error, j.result
        FROM jobs j JOIN job_definitions d ON d.id = j.definition_id WHERE j.id = ANY(${[...ids]}::uuid[])`;
    const now = new Date();
    return new Map(rows.map((r) => [r.jobId, toView(r, now)]));
  }

  private async view(id: string): Promise<JobView> {
    return (await this.views([id])).get(id)!;
  }

  async control(principal: Principal, id: string, action: JobControl): Promise<JobView> {
    await this.owned(principal, id);
    await this.store.change(id, async (tx, job) => {
      if (!canRunJob(principal, job.definition) && !isAdmin(principal)) throw forbidden(`Cliente nao pode controlar ${job.definition}`);
      const changed = await this.apply(tx, job, action);
      if (changed) await audit(tx, { actor: principal.name, action: `job.${action}`, targetType: 'job', targetId: id, before: { status: job.status } });
      return true;
    });
    return this.view(id);
  }

  /** Repetir um comando ja atendido nao e erro; pedir algo impossivel no estado atual e 409. */
  private async apply(tx: Tx, job: LockedJob, action: JobControl): Promise<boolean> {
    const refuse = (detail: string) => conflict('estado-invalido', detail, { jobStatus: job.status });
    switch (action) {
      case 'cancel':
        if (job.status === 'CANCELLING' || job.status === 'CANCELLED') return false;
        if (!isCancellable(job) && job.status !== 'FAILED') throw refuse('O resultado ja foi ou esta sendo ativado');
        await this.store.requestCancel(tx, job.id);
        return true;
      case 'pause':
        if (job.status === 'PAUSED') return false;
        if (!(['PENDING', 'PLANNING', 'RUNNING'] as JobStatus[]).includes(job.status)) throw refuse('So e possivel pausar antes da ativacao');
        if (job.mode !== 'CHUNKED' && job.status !== 'PENDING') throw refuse(`${job.mode} nao tem ponto de pausa depois de iniciado; use o cancelamento`);
        await tx.$executeRaw`UPDATE jobs SET status = 'PAUSED', resume_status = ${job.status} WHERE id = ${job.id}::uuid`;
        await this.store.parkQueued(tx, job.id);
        return true;
      case 'resume':
        if (job.status !== 'PAUSED') throw refuse('O job nao esta pausado');
        await tx.$executeRaw`UPDATE jobs SET status = resume_status, resume_status = NULL WHERE id = ${job.id}::uuid`;
        return true;
      case 'retry-failed': {
        if (job.status !== 'FAILED') throw refuse('So um job FAILED pode ser retomado');
        const discarded = await tx.jobChunk.findUnique({ where: { jobId_number: { jobId: job.id, number: DISCARD } }, select: { id: true } });
        if (discarded) throw refuse('A area temporaria ja foi descartada; inicie um novo job');
        await tx.$executeRaw`UPDATE job_chunks SET status = 'PENDING', dispatch_id = NULL, attempt_token = NULL, attempts = 0, heartbeat_at = NULL, finished_at = NULL WHERE job_id = ${job.id}::uuid AND status IN ('FAILED', 'LOST')`;
        await tx.$executeRaw`UPDATE jobs SET status = 'PENDING', failed_chunks = 0, finished_at = NULL, error = NULL, run_after = NULL WHERE id = ${job.id}::uuid`;
        return true;
      }
    }
  }

  /** So o cliente executor da definicao. `admin` nao basta: forjar conclusao ativaria resultado que nao existe. */
  private async assertExecutor(principal: Principal, id: string, number: number): Promise<void> {
    const job = isUuid(id) ? await this.db.client.job.findUnique({ where: { id }, select: { definition: { select: { mode: true, executorClientId: true } } } }) : null;
    if (job?.definition.mode !== 'ASYNC' || number !== 1) throw notFound('Execucao');
    if (job.definition.executorClientId !== principal.clientId) throw forbidden('Somente o executor deste job pode informar andamento');
  }

  async heartbeat(principal: Principal, id: string, number: number, raw: unknown): Promise<{ cancelRequested: boolean }> {
    await this.assertExecutor(principal, id, number);
    const input = parseInput(heartbeatInput, raw);
    const result = await this.store.heartbeat(id, number, input.attemptToken, input.progress ?? null);
    if (!result) throw staleToken();
    return result;
  }

  async complete(principal: Principal, id: string, number: number, raw: unknown): Promise<void> {
    await this.assertExecutor(principal, id, number);
    const input = parseInput(completeInput, raw);
    if (input.result && hasUnstorableText(JSON.stringify(input.result))) throw unprocessable('texto-invalido', 'result contem caractere NUL ou Unicode invalido');
    await this.close(id, number, input.attemptToken, 'DONE', (chunk) => this.store.complete(chunk, input.result ?? null));
  }

  async fail(principal: Principal, id: string, number: number, raw: unknown): Promise<void> {
    await this.assertExecutor(principal, id, number);
    const input = parseInput(failInput, raw);
    await this.close(id, number, input.attemptToken, 'FAILED', (chunk) => this.store.fail(chunk, maskedSnippet(input.error, 500)));
  }

  /** Repeticao com o mesmo token e o mesmo desfecho (resposta perdida) e aceita; o resto e token antigo. */
  private async close(jobId: string, number: number, attemptToken: string, status: 'DONE' | 'FAILED', apply: (chunk: { id: string; jobId: string; number: number; token: string }) => Promise<true | null>): Promise<void> {
    const chunk = await this.db.client.jobChunk.findUnique({ where: { jobId_number: { jobId, number } }, select: { id: true } });
    if (!chunk) throw staleToken();
    if (await apply({ id: chunk.id, jobId, number, token: attemptToken })) return;
    const current = await this.db.client.jobChunk.findUniqueOrThrow({ where: { id: chunk.id }, select: { status: true, attemptToken: true } });
    if (current.status !== status || current.attemptToken !== attemptToken) throw staleToken();
  }
}

const isCancellable = (job: LockedJob): boolean => !TERMINAL.includes(job.status) && job.status !== 'FINALIZING' && job.status !== 'CANCELLING';
const staleToken = () => conflict('token-antigo', 'Esta execucao foi substituida, dada como perdida ou ja terminou: interrompa a rotina');
