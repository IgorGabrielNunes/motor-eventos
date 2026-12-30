import { JobService, type JobDefinitionInput, type JobView } from '../../../src/modules/jobs/job.service.js';
import { hasValidSignature, startDestination, type Received, type Reply } from './destination.js';
import type { TestEngine } from './engine.js';
import { eventually } from './wait.js';

type Body = { jobId: string; chunk?: number; cursor?: number | null; chunkParams?: { indice: number }; attemptToken?: string; params: Record<string, unknown> };
export type Call = { action: string; body: Body; request: Received };

/** Executor em lotes como um ERP faria: area temporaria por (job, lote) e ativacao unica no finalize. */
export async function startExecutor(engine: TestEngine, options: { chunks?: number; pageSize?: number } = {}) {
  const { chunks = 5, pageSize = 100 } = options;
  const staging = new Map<string, Map<number, number>>();
  const activated = new Map<string, number[]>();
  const calls: Call[] = [];
  const state: { reply: (call: Call) => Reply | undefined; running: number; maxRunning: number; finalizeEffects: number } = { reply: () => undefined, running: 0, maxRunning: 0, finalizeEffects: 0 };

  const server = await startDestination(async (request) => {
    const body = JSON.parse(request.body) as Body;
    const call = { action: request.path.split('/').pop()!, body, request };
    calls.push(call);
    if (call.action === 'execute') state.maxRunning = Math.max(state.maxRunning, ++state.running);
    try {
      const custom = state.reply(call);
      if (custom?.delayMs) await new Promise((r) => setTimeout(r, custom.delayMs));
      if (custom && (custom.status >= 300 || custom.body !== undefined)) return { ...custom, delayMs: 0 };
      const area = staging.get(body.jobId) ?? new Map<number, number>();
      staging.set(body.jobId, area);
      switch (call.action) {
        case 'plan': {
          const from = body.cursor ?? 0;
          const to = Math.min(from + pageSize, chunks);
          return { status: 200, body: JSON.stringify({ chunks: Array.from({ length: to - from }, (_, i) => ({ indice: from + i })), nextCursor: to < chunks ? to : null }) };
        }
        case 'execute':
          area.set(body.chunk!, body.chunkParams!.indice);
          return { status: 200 };
        case 'finalize':
          if (!activated.has(body.jobId)) {
            state.finalizeEffects += 1;
            activated.set(body.jobId, [...area.values()].sort((a, b) => a - b));
          }
          return { status: 200, body: '{"ativados":true}' };
        case 'discard':
          staging.delete(body.jobId);
          return { status: 200 };
        default:
          return { status: 202 };
      }
    } finally {
      if (call.action === 'execute') state.running -= 1;
    }
  });

  const { destination, secret } = await engine.api.catalog.createDestination('t', { name: `executor-${Math.random().toString(36).slice(2, 10)}`, url: `${server.url}/lista` });
  const count = (action: string, jobId?: string) => calls.filter((c) => c.action === action && (!jobId || c.body.jobId === jobId)).length;
  return { ...server, destinationId: destination.id, state, calls, staging, activated, count, signed: (r: Received) => hasValidSignature(secret, r.headers, r.body) };
}

let sequence = 0;

export function jobsOf(engine: TestEngine) {
  const service = engine.api.app.get(JobService);
  const call = (method: 'GET' | 'POST', url: string, payload?: object, token = engine.token) =>
    engine.api.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...(url === '/v1/jobs' ? { 'idempotency-key': `job-${++sequence}` } : {}) }, ...(method === 'POST' ? { payload: payload ?? {} } : {}) });
  const define = async (input: Partial<JobDefinitionInput>) => {
    const name = `job.teste-${++sequence}`;
    await service.registerDefinition('t', { name, mode: 'CHUNKED', paramsSchema: { type: 'object' }, ...input });
    return name;
  };
  const start = async (definition: string, extra: object = {}): Promise<string> => {
    const response = await call('POST', '/v1/jobs', { definition, ...extra });
    if (response.statusCode !== 202) throw new Error(`start: ${response.statusCode} ${response.body}`);
    return response.json<{ jobId: string }>().jobId;
  };
  const get = async (id: string): Promise<JobView> => (await call('GET', `/v1/jobs/${id}`)).json<JobView>();
  const until = (id: string, ...status: string[]) => eventually(() => get(id), (j) => status.includes(j.status), 40_000);
  const events = (id: string) => engine.db.client.message.findMany({ where: { subject: `job/${id}` }, orderBy: { id: 'asc' } });
  const chunks = (id: string) => engine.db.client.jobChunk.findMany({ where: { jobId: id }, orderBy: { number: 'asc' } });
  return { service, call, define, start, get, until, events, chunks };
}
