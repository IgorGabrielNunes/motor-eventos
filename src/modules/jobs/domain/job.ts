export const JOB_STATUSES = ['PENDING', 'PLANNING', 'RUNNING', 'FINALIZING', 'COMPLETED', 'FAILED', 'PAUSED', 'CANCELLING', 'CANCELLED'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export type JobMode = 'CHUNKED' | 'ASYNC' | 'LOCAL';
export type ChunkStatus = 'PENDING' | 'QUEUED' | 'RUNNING' | 'RETRYING' | 'DONE' | 'FAILED' | 'LOST' | 'CANCELLED';
export type ConcurrencyPolicy = 'QUEUE' | 'REJECT' | 'REPLACE';

/** Etapas de controle usam o mesmo mecanismo dos lotes (fila, lease, retry), com numeros fora de 1..N. */
export const PLAN = 0;
export const FINALIZE = -1;
export const DISCARD = -2;
export type ChunkKind = 'plan' | 'execute' | 'finalize' | 'discard';
export const kindOf = (number: number): ChunkKind => (number > 0 ? 'execute' : number === PLAN ? 'plan' : number === FINALIZE ? 'finalize' : 'discard');

export const TERMINAL: readonly JobStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];
export const EVENT_BY_STATUS = { COMPLETED: 'motor.job.concluido', FAILED: 'motor.job.falhou', CANCELLED: 'motor.job.cancelado' } as const;

export type ExecutionWindow = { start: string | null; end: string | null; timeZone: string };

/** `HH:MM` no fuso da janela. Se o fim e menor que o inicio, a janela atravessa a meia-noite. Fim exclusivo. */
export function isWindowOpen(window: ExecutionWindow, now: Date): boolean {
  if (!window.start || !window.end) return true;
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: window.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  if (window.start === window.end) return true;
  return window.start < window.end ? time >= window.start && time < window.end : time >= window.start || time < window.end;
}

export const isTimeZone = (value: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

const SUCCESSES_TO_GROW = 10;
export type ExecutorLoad = { max: number; current: number; streak: number };

/** Cai pela metade ao primeiro sinal de sobrecarga e volta de um em um: protege o ERP e recupera sem oscilar. */
export function adjustLoad(load: ExecutorLoad, signal: 'overloaded' | 'success'): ExecutorLoad {
  if (signal === 'overloaded') return { ...load, current: Math.max(1, Math.floor(load.current / 2)), streak: 0 };
  if (load.current >= load.max) return { ...load, streak: 0 };
  return load.streak + 1 >= SUCCESSES_TO_GROW ? { ...load, current: load.current + 1, streak: 0 } : { ...load, streak: load.streak + 1 };
}

export const isOverloadSignal = (httpStatus: number | undefined, error: string | undefined): boolean => httpStatus === 429 || httpStatus === 503 || error === 'timeout';

export type Progress = { status: JobStatus; mode: JobMode; total: number; done: number; reported: number | null; startedAt: Date | null };

export function percentOf(p: Progress): number {
  if (p.status === 'COMPLETED') return 100;
  if (p.mode !== 'CHUNKED') return Math.min(99, Math.floor(p.reported ?? 0));
  return p.total === 0 ? 0 : Math.min(99, Math.floor((p.done / p.total) * 100));
}

/** Projecao linear pelo ritmo ate agora; null quando ainda nao ha base para estimar. */
export function estimateEnd(p: Progress, now: Date): Date | null {
  if (p.status !== 'RUNNING' || !p.startedAt) return null;
  const fraction = p.mode === 'CHUNKED' ? (p.total ? p.done / p.total : 0) : (p.reported ?? 0) / 100;
  if (fraction <= 0) return null;
  const elapsed = now.getTime() - p.startedAt.getTime();
  return new Date(now.getTime() + (elapsed / Math.min(fraction, 1)) * (1 - Math.min(fraction, 1)));
}

export type JobSnapshot = {
  status: JobStatus;
  mode: JobMode;
  total: number;
  done: number;
  failed: number;
  /** Lotes no broker ou em execucao. */
  inFlight: number;
  /** Algum lote ja chegou a ser tentado, entao pode haver area temporaria no executor. */
  touched: boolean;
  plan: ChunkStatus | null;
  finalize: ChunkStatus | null;
  discard: ChunkStatus | null;
};
export type JobStep = { kind: 'enter'; status: JobStatus; addChunk?: number } | { kind: 'add-chunk'; number: number } | { kind: 'finish'; status: 'COMPLETED' | 'FAILED' | 'CANCELLED' };

const isBroken = (status: ChunkStatus | null): boolean => status === 'FAILED' || status === 'LOST';

/**
 * Proximo passo do job a partir dos lotes, ou null se nao ha o que fazer. Quem chama segura o lock da linha
 * do job, por isso cada passo acontece uma unica vez mesmo com lotes terminando juntos.
 *
 * Um job so termina com zero lotes em andamento: terminar libera a concurrencyKey, e um lote ainda rodando
 * conviveria com o proximo job da mesma chave.
 */
export function nextStep(job: JobSnapshot): JobStep | null {
  if (job.status === 'CANCELLING') {
    if (job.inFlight > 0) return null;
    // ASYNC que terminou antes de perceber o cancelamento ja produziu efeito: dizer CANCELLED seria falso.
    if (job.mode !== 'CHUNKED') return { kind: 'finish', status: job.total > 0 && job.done === job.total ? 'COMPLETED' : 'CANCELLED' };
    if (!job.touched) return { kind: 'finish', status: 'CANCELLED' };
    if (job.discard === null) return { kind: 'add-chunk', number: DISCARD };
    return job.discard === 'DONE' || isBroken(job.discard) ? { kind: 'finish', status: 'CANCELLED' } : null;
  }
  if (job.status !== 'PLANNING' && job.status !== 'RUNNING' && job.status !== 'FINALIZING') return null;
  if (job.failed > 0 || isBroken(job.plan) || isBroken(job.finalize)) return job.inFlight > 0 ? null : { kind: 'finish', status: 'FAILED' };
  if (job.status === 'PLANNING') return job.plan === 'DONE' ? { kind: 'enter', status: 'RUNNING' } : null;
  if (job.status === 'FINALIZING') return job.finalize === 'DONE' ? { kind: 'finish', status: 'COMPLETED' } : null;
  if (job.done < job.total) return null;
  return job.mode === 'CHUNKED' ? { kind: 'enter', status: 'FINALIZING', addChunk: FINALIZE } : { kind: 'finish', status: 'COMPLETED' };
}

/** Lotes que podem ir ao broker em cada estado. `finalize` e `discard` sao curtos e nao esperam a janela. */
export function releasableRange(status: JobStatus, windowOpen: boolean): { min: number; max: number } | null {
  if (status === 'FINALIZING') return { min: FINALIZE, max: FINALIZE };
  if (status === 'CANCELLING' || status === 'FAILED') return { min: DISCARD, max: DISCARD };
  if (!windowOpen) return null;
  if (status === 'PLANNING') return { min: PLAN, max: PLAN };
  return status === 'RUNNING' ? { min: 1, max: 2_147_483_647 } : null;
}

export type SlotRequest = { id: string; inFlight: number; max: number };

/** Um slot por vez para quem tem menos lotes em andamento: job grande nao deixa o pequeno esperando. */
export function shareSlots(jobs: readonly SlotRequest[], free: number): Map<string, number> {
  const granted = new Map<string, number>();
  const load = (j: SlotRequest) => j.inFlight + (granted.get(j.id) ?? 0);
  for (let slot = 0; slot < free; slot++) {
    const next = jobs.filter((j) => load(j) < j.max).sort((a, b) => load(a) - load(b))[0];
    if (!next) break;
    granted.set(next.id, (granted.get(next.id) ?? 0) + 1);
  }
  return granted;
}

/** Fora do ar, e nao erro daquele lote: abre o circuito e nao pode esgotar as tentativas do lote. */
export const isUnavailable = (httpStatus: number | undefined, error: string | undefined): boolean =>
  httpStatus === undefined ? error !== 'timeout' : httpStatus === 429 || (httpStatus >= 502 && httpStatus <= 504);
