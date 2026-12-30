import { ConsumerStatus } from 'rabbitmq-client';
import { errorMessage, sleep } from '../../shared/async.js';
import type { CircuitBreaker } from '../../shared/circuit/circuit-breaker.js';
import type { Logger } from '../../shared/logger.js';
import type { Metrics } from '../observability/metrics.js';
import { isOverloadSignal, isUnavailable } from './domain/job.js';
import { parsePlanPage, type ExecutorClient, type ExecutorResult } from './infra/executor-client.js';
import { MAX_ATTEMPTS, type ChunkClaim, type ChunkWork, type JobStore } from './infra/job-store.js';
import type { JobSchedulerStore } from './infra/job-scheduler-store.js';
import type { LocalRunner } from './local/local-runner.js';

export type ChunkMessage = { chunkId: string; jobId: string; dispatchId: string; traceparent: string | null };

const NACK_PAUSE_MS = 500;

export const circuitKey = (destinationId: string): string => `job:${destinationId}`;

/** Um lote, do consumo ao retorno. Estado no Postgres antes do ack, como nas entregas. */
export class ProcessChunk {
  constructor(
    private readonly store: JobStore,
    private readonly scheduler: JobSchedulerStore,
    private readonly executor: ExecutorClient,
    private readonly local: LocalRunner,
    private readonly circuit: CircuitBreaker,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly lease: { marginMs: number; localMs: number },
  ) {}

  async execute(message: ChunkMessage, suspend: () => void): Promise<ConsumerStatus> {
    let claim: ChunkClaim;
    try {
      claim = await this.store.claim(message.chunkId, message.dispatchId, this.lease);
    } catch (err) {
      this.logger.error({ err }, 'claim do lote falhou; devolvendo sem consumir tentativa');
      await sleep(NACK_PAUSE_MS);
      return ConsumerStatus.NACK;
    }
    if (claim.kind === 'stale') return ConsumerStatus.ACK;
    const { work } = claim;
    if (work.mode === 'LOCAL') {
      // Ack imediato: calculo longo nao pode prender a mensagem alem do consumer_timeout. O lease cobre a morte do processo.
      this.local.start(work);
      return ConsumerStatus.ACK;
    }

    let result: ExecutorResult;
    try {
      result = await this.executor.call(work, message.traceparent);
    } catch (err) {
      // Falha nossa (banco, decifragem), anterior ao envio: nao pesa contra o executor nem contra o lote.
      this.logger.error({ err }, 'chamada ao executor nao foi feita');
      await sleep(NACK_PAUSE_MS);
      const parked = await this.store.park(work, errorMessage(err).slice(0, 500)).catch(() => false);
      return parked ? ConsumerStatus.ACK : ConsumerStatus.REQUEUE;
    }
    this.metrics.jobChunkDuration.observe({ definition: work.definition, kind: work.kind }, result.durationMs / 1000);
    this.metrics.jobChunks.inc({ definition: work.definition, kind: work.kind, outcome: result.outcome });
    const fields = { definition: work.definition, chunk: work.number, kind: work.kind, attempt: work.attempt, outcome: result.outcome, httpStatus: result.httpStatus, durationMs: result.durationMs, reason: result.error };
    try {
      const unavailable = await this.protectExecutor(work, result, suspend);
      const status = await this.record(work, result, unavailable);
      this.logger[result.outcome === 'SUCCESS' ? 'info' : result.outcome === 'TEMPORARY' ? 'warn' : 'error'](fields, 'lote processado');
      // Preenche ja o slot que abriu; se falhar, o ciclo do agendador faz.
      if (status !== ConsumerStatus.REQUEUE) await this.scheduler.release(work.destinationId).catch((err: unknown) => this.logger.warn({ err }, 'liberacao adiada para o proximo ciclo'));
      return status;
    } catch (err) {
      this.logger.error({ ...fields, err }, 'resultado do lote nao foi gravado; sera repetido quando o lease vencer');
      return ConsumerStatus.REQUEUE;
    }
  }

  /** Devolve true quando o circuito esta aberto, isto e, a culpa nao e deste lote. */
  private async protectExecutor(work: ChunkWork, result: ExecutorResult, suspend: () => void): Promise<boolean> {
    const id = work.destinationId!;
    const signal = result.outcome === 'SUCCESS' ? 'success' : isOverloadSignal(result.httpStatus, result.error) ? 'overloaded' : null;
    if (signal) {
      const limit = await this.scheduler.adjust(id, signal);
      if (limit !== null) this.logger.warn({ definition: work.definition, limit, signal }, 'limite de lotes simultaneos do executor ajustado');
    }
    if (result.outcome !== 'TEMPORARY' || !isUnavailable(result.httpStatus, result.error)) {
      // Timeout nao prova que o executor esta no ar, nem que esta fora.
      if (result.httpStatus !== undefined) await this.circuit.onSuccess(circuitKey(id));
      return false;
    }
    const state = await this.circuit.onFailure(circuitKey(id));
    if (state === 'counting') return false;
    suspend();
    if (state === 'opened') this.logger.error({ definition: work.definition, reason: result.error }, 'circuito do executor aberto');
    return true;
  }

  private async record(work: ChunkWork, result: ExecutorResult, unavailable: boolean): Promise<ConsumerStatus> {
    const error = result.error ?? 'falhou';
    if (work.mode === 'ASYNC' && (result.outcome === 'SUCCESS' || (result.outcome === 'TEMPORARY' && result.maybeReceived))) {
      await this.store.markStarted(work, result.outcome === 'SUCCESS' ? null : `disparo sem confirmacao (${error}); aguardando heartbeat`);
      return ConsumerStatus.ACK;
    }
    if (result.outcome === 'TEMPORARY') {
      if (unavailable && work.attempt < MAX_ATTEMPTS) {
        await this.store.park(work, error);
        return ConsumerStatus.ACK;
      }
      if (work.attempt >= MAX_ATTEMPTS) {
        await this.store.fail(work, `${error} (${work.attempt} tentativas)`);
        return ConsumerStatus.DROP;
      }
      await this.store.retryLater(work, error);
      return ConsumerStatus.REQUEUE;
    }
    if (result.outcome === 'PERMANENT') {
      await this.store.fail(work, error);
      return ConsumerStatus.DROP;
    }
    if (work.kind !== 'plan') {
      const summary = work.kind === 'finalize' && isPlainObject(result.body) ? result.body : null;
      await this.store.complete(work, summary);
      return ConsumerStatus.ACK;
    }
    const page = parsePlanPage(result.body, work.totalChunks);
    if ('problem' in page) {
      await this.store.fail(work, page.problem.slice(0, 500));
      return ConsumerStatus.DROP;
    }
    await this.store.savePlanPage(work, page);
    return ConsumerStatus.ACK;
  }
}

export const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
