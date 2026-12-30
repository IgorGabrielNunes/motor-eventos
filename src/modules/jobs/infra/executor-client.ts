import { z } from 'zod';
import type { SecretBox } from '../../../shared/crypto/secret-box.js';
import type { Database } from '../../../shared/db/database.js';
import type { SecureHttpClient } from '../../../shared/egress/http-client.js';
import { describeHttpError, outcomeOfError, outcomeOfStatus, type AttemptOutcome } from '../../../shared/egress/outcome.js';
import { signWebhook } from '../../../shared/webhook-signature.js';
import { activeSecrets } from '../../catalog/catalog.service.js';
import type { ChunkWork, PlanPage } from './job-store.js';

export const MAX_CHUNKS_PER_PAGE = 5_000;
export const MAX_CHUNKS_PER_JOB = 200_000;
const PLAN_RESPONSE_BYTES = 8 * 1024 * 1024;
const RESPONSE_BYTES = 64 * 1024;

const planResponse = z.object({
  chunks: z.array(z.record(z.string(), z.unknown())).max(MAX_CHUNKS_PER_PAGE),
  nextCursor: z.union([z.string().min(1).max(2_000), z.number(), z.record(z.string(), z.unknown())]).nullish(),
});

export type ExecutorResult = {
  outcome: AttemptOutcome;
  durationMs: number;
  httpStatus?: number;
  error?: string;
  body?: unknown;
  /** Sem resposta depois de a requisicao poder ter chegado: o executor talvez esteja trabalhando nela. */
  maybeReceived?: boolean;
};

const PATHS = { plan: 'plan', execute: 'execute', finalize: 'finalize', discard: 'discard' } as const;
/** Falhas anteriores ao envio: com certeza o executor nao viu a requisicao. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'EGRESS_BLOCKED']);

export function endpoint(base: string, action: string): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${action}`;
  return url.toString();
}

/** Chama o sistema executor com a mesma assinatura e a mesma protecao de saida das entregas. */
export class ExecutorClient {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly http: SecureHttpClient,
  ) {}

  async call(work: ChunkWork, traceparent: string | null): Promise<ExecutorResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const destination = await this.db.client.destination.findUniqueOrThrow({ where: { id: work.destinationId! } });
    const body = JSON.stringify(requestBody(work));
    try {
      const response = await this.http.post({
        url: endpoint(destination.url, work.mode === 'ASYNC' ? 'start' : PATHS[work.kind]),
        body,
        timeoutMs: work.timeoutMs,
        maxResponseBytes: work.kind === 'plan' ? PLAN_RESPONSE_BYTES : RESPONSE_BYTES,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          ...signWebhook(activeSecrets(this.box, destination), work.id, body),
          'x-motor-job-id': work.jobId,
          'x-motor-attempt': String(work.attempt),
          ...(traceparent ? { traceparent } : {}),
        },
      });
      const outcome = outcomeOfStatus(response.status);
      if (outcome !== 'SUCCESS') return { outcome, durationMs: elapsed(), httpStatus: response.status, error: `HTTP ${response.status}` };
      return { outcome, durationMs: elapsed(), httpStatus: response.status, ...(response.truncated ? {} : { body: parseJson(response.body) }) };
    } catch (err) {
      const code = errorCode(err);
      return { outcome: outcomeOfError(err), durationMs: elapsed(), error: describeHttpError(err).slice(0, 500), maybeReceived: !NOT_SENT.has(code ?? '') };
    }
  }
}

function errorCode(err: unknown): string | undefined {
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: unknown };
  if (typeof code === 'string') return code;
  return cause ? errorCode(cause) : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function requestBody(work: ChunkWork): object {
  const job = { jobId: work.jobId, definition: work.definition, version: work.version, params: work.jobParams };
  if (work.mode === 'ASYNC') return { ...job, chunk: work.number, attemptToken: work.token, callbackPath: `/v1/jobs/${work.jobId}/chunks/${work.number}` };
  switch (work.kind) {
    case 'plan':
      return { ...job, cursor: (work.params as { cursor?: unknown }).cursor ?? null };
    case 'execute':
      return { ...job, chunk: work.number, totalChunks: work.totalChunks, chunkParams: work.params };
    default:
      return { ...job, totalChunks: work.totalChunks };
  }
}

/** Valida a pagina do plano. Contrato quebrado nao melhora com nova tentativa: quem chama falha o job. */
export function parsePlanPage(body: unknown, alreadyPlanned: number): PlanPage | { problem: string } {
  const parsed = planResponse.safeParse(body);
  if (!parsed.success) return { problem: `resposta de plan invalida: ${parsed.error.issues.map((i) => `/${i.path.join('/')} ${i.message}`).slice(0, 3).join('; ')}` };
  const { chunks, nextCursor = null } = parsed.data;
  if (nextCursor !== null && !chunks.length) return { problem: 'plan devolveu nextCursor sem nenhum lote: a paginacao nao terminaria' };
  if (alreadyPlanned + chunks.length > MAX_CHUNKS_PER_JOB) return { problem: `plano acima de ${MAX_CHUNKS_PER_JOB} lotes` };
  return { chunks, nextCursor };
}
