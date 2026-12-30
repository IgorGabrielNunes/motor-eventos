import { Worker } from 'node:worker_threads';
import { errorMessage } from '../../../shared/async.js';
import type { Logger } from '../../../shared/logger.js';
import type { Metrics } from '../../observability/metrics.js';
import type { ChunkWork, JobStore } from '../infra/job-store.js';

type Outcome = { result: object | null } | { error: string } | 'stopped';

/** Executa handlers LOCAL em worker threads, renovando o lease. Cancelar o job ou perder o lease encerra a thread. */
export class LocalRunner {
  private readonly running = new Map<string, { stop: () => void; done: Promise<void> }>();
  private stopping = false;

  constructor(
    private readonly store: JobStore,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly leaseMs: number,
  ) {}

  start(work: ChunkWork): void {
    const abort = new AbortController();
    const done = this.run(work, abort.signal)
      .catch((err: unknown) => this.logger.error({ err, definition: work.definition }, 'resultado do handler LOCAL nao foi gravado; sera repetido'))
      .finally(() => this.running.delete(work.token));
    this.running.set(work.token, { stop: () => abort.abort(), done });
  }

  /** Encerra as threads e devolve os lotes a fila de espera, para outra replica assumir ja. */
  async stop(): Promise<void> {
    this.stopping = true;
    const running = [...this.running.values()];
    running.forEach((r) => r.stop());
    await Promise.all(running.map((r) => r.done));
  }

  private async run(work: ChunkWork, signal: AbortSignal): Promise<void> {
    const started = performance.now();
    const outcome = await this.inThread(work, signal);
    const seconds = (performance.now() - started) / 1000;
    if (outcome === 'stopped') {
      // Cancelado: sai de RUNNING e o job segue para o estado final. No encerramento, volta a fila.
      await this.store.park(work, this.stopping ? 'processo encerrado; sera repetido' : null);
      return;
    }
    const success = 'result' in outcome;
    this.metrics.jobChunkDuration.observe({ definition: work.definition, kind: work.kind }, seconds);
    this.metrics.jobChunks.inc({ definition: work.definition, kind: work.kind, outcome: success ? 'SUCCESS' : 'PERMANENT' });
    if (success) await this.store.complete(work, outcome.result);
    else await this.store.fail(work, outcome.error.slice(0, 500));
    this.logger[success ? 'info' : 'error']({ definition: work.definition, reason: success ? undefined : outcome.error }, 'handler LOCAL terminou');
  }

  private inThread(work: ChunkWork, signal: AbortSignal): Promise<Outcome> {
    return new Promise((resolve) => {
      let progress: number | null = null;
      const thread = new Worker(new URL('./thread.js', import.meta.url), { workerData: { handler: work.handler, params: work.jobParams }, env: {} });
      const finish = (outcome: Outcome) => {
        clearInterval(renewal);
        signal.removeEventListener('abort', stop);
        void thread.terminate();
        resolve(outcome);
      };
      const stop = () => finish('stopped');
      const renewal = setInterval(() => {
        this.store.renewLocal(work, this.leaseMs, progress).then(
          (alive) => alive || stop(),
          (err: unknown) => this.logger.warn({ err }, 'lease do handler LOCAL nao renovado; nova tentativa em seguida'),
        );
      }, this.leaseMs / 4);
      thread.on('message', (message: { progress?: number; result?: object | null }) => {
        if (message.progress !== undefined) progress = message.progress;
        else finish({ result: message.result ?? null });
      });
      thread.on('error', (err) => finish({ error: errorMessage(err) }));
      thread.on('exit', (code) => finish({ error: `thread terminou sem resultado (codigo ${code})` }));
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop);
    });
  }
}
