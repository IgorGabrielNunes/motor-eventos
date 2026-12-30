import { ConsumerStatus, type AsyncMessage, type Connection, type Consumer } from 'rabbitmq-client';
import { Loop, sleep } from '../../shared/async.js';
import { AdjustableConsumer } from '../../shared/broker/adjustable-consumer.js';
import { DLQ_JOBS, jobQueue } from '../../shared/broker/names.js';
import type { CircuitBreaker, CircuitState } from '../../shared/circuit/circuit-breaker.js';
import type { Database } from '../../shared/db/database.js';
import { isUuid } from '../../shared/ids.js';
import { withLogContext, type Logger } from '../../shared/logger.js';
import { deadReason } from '../delivery/dead-letter-consumer.js';
import { CIRCUIT_GAUGE, type Metrics } from '../observability/metrics.js';
import { inSpan, SpanKind } from '../../shared/tracing.js';
import type { JobSchedulerStore } from './infra/job-scheduler-store.js';
import type { JobStore } from './infra/job-store.js';
import { circuitKey, type ChunkMessage, type ProcessChunk } from './process-chunk.js';

export function parseChunkMessage(message: AsyncMessage): (ChunkMessage & { traceparent: string | null }) | null {
  const body = message.body as { chunkId?: unknown; jobId?: unknown } | null;
  if (!body || !isUuid(body.chunkId) || !isUuid(body.jobId) || !isUuid(message.messageId)) return null;
  const traceparent: unknown = message.headers?.['traceparent'];
  return { chunkId: body.chunkId, jobId: body.jobId, dispatchId: message.messageId, traceparent: typeof traceparent === 'string' ? traceparent : null };
}

/** Admite jobs, libera lotes, procura execucoes perdidas e mantem um consumidor por definicao. */
export class JobSupervisor {
  private readonly consumers = new Map<string, AdjustableConsumer>();
  private readonly loops: Loop[];
  private deadLetters: Consumer | undefined;

  constructor(
    private readonly connection: Connection,
    private readonly db: Database,
    private readonly store: JobStore,
    private readonly scheduler: JobSchedulerStore,
    private readonly process: ProcessChunk,
    private readonly circuit: CircuitBreaker,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly options: { syncMs: number; probeTtlMs: number },
  ) {
    const report = (what: string) => (err: unknown) => logger.error({ err }, what);
    this.loops = [
      new Loop(options.syncMs, () => this.syncConsumers(), report('falha ao sincronizar definicoes de job')),
      new Loop(options.syncMs, () => this.schedule(), report('falha no ciclo do agendador')),
    ];
  }

  start(): void {
    for (const loop of this.loops) loop.start();
    this.deadLetters = this.connection.createConsumer({ queue: DLQ_JOBS, queueOptions: { passive: true }, qos: { prefetchCount: 10 }, concurrency: 10 }, (message) => this.handleDead(message));
    this.deadLetters.on('error', (err: { code?: string }) => {
      if (err.code !== 'NOT_FOUND') this.logger.warn({ err }, 'consumidor da DLQ de jobs com erro; o cliente reconecta');
    });
  }

  async stop(): Promise<void> {
    await Promise.all(this.loops.map((l) => l.stop()));
    await Promise.all([this.deadLetters?.close(), ...[...this.consumers.values()].map((c) => c.close())]);
  }

  async schedule(): Promise<void> {
    for (const lost of await this.store.findLost()) {
      const outcome = await this.store.markLost(lost.id, lost.jobId);
      if (!outcome) continue;
      if (outcome.mode === 'ASYNC') this.metrics.jobsLost.inc({ definition: outcome.definition });
      this.logger[outcome.retried ? 'warn' : 'error']({ jobId: lost.jobId, definition: outcome.definition, retried: outcome.retried }, 'execucao sem sinal de vida no prazo');
    }
    for (const id of await this.scheduler.admissible()) {
      await this.store.admit(id).catch((err: unknown) => this.logger.debug({ err, jobId: id }, 'admissao perdida para outra replica'));
    }
    for (const executor of await this.scheduler.activeExecutors()) {
      if (executor && (await this.circuit.state(circuitKey(executor))) === 'OPEN') continue;
      await this.scheduler.release(executor);
    }
  }

  /** Versoes diferentes dividem a fila pelo nome, e podem apontar para executores diferentes: vale o pior circuito. */
  private async syncConsumers(): Promise<void> {
    const rows = await this.db.client.jobDefinition.findMany({ select: { name: true, maxConcurrency: true, destinationId: true, destination: { select: { name: true } } } });
    const states = new Map<string, CircuitState>();
    for (const row of rows) {
      if (!row.destinationId || states.has(row.destinationId)) continue;
      const state = await this.circuit.state(circuitKey(row.destinationId));
      states.set(row.destinationId, state);
      this.metrics.jobCircuitState.set({ destination: row.destination!.name }, CIRCUIT_GAUGE[state]);
    }
    for (const [name, versions] of Map.groupBy(rows, (r) => r.name)) {
      const executors = [...new Set(versions.flatMap((v) => v.destinationId ?? []))];
      let prefetch = Math.max(...versions.map((v) => v.maxConcurrency));
      if (executors.some((e) => states.get(e) === 'OPEN')) prefetch = 0;
      else {
        for (const e of executors.filter((x) => states.get(x) === 'HALF_OPEN')) prefetch = prefetch && (await this.circuit.acquireProbe(circuitKey(e), this.options.probeTtlMs)) ? 1 : 0;
      }
      this.consumerFor(name).adjust(prefetch);
    }
  }

  private consumerFor(name: string): AdjustableConsumer {
    let consumer = this.consumers.get(name);
    if (!consumer) {
      consumer = new AdjustableConsumer(this.connection, jobQueue(name), jobQueue(name), (message, suspend) => this.handle(message, suspend), this.logger);
      this.consumers.set(name, consumer);
      // Serie que nasce ja em 1 nao conta como aumento no Prometheus: a primeira falha passaria sem alerta.
      this.metrics.jobsFinished.inc({ definition: name, status: 'FAILED' }, 0);
      this.metrics.jobsLost.inc({ definition: name }, 0);
    }
    return consumer;
  }

  private handle(message: AsyncMessage, suspend: () => void): Promise<ConsumerStatus> {
    const reference = parseChunkMessage(message);
    if (!reference) {
      this.logger.error({ queue: message.routingKey }, 'mensagem de lote sem referencia valida enviada para a DLQ');
      return Promise.resolve(ConsumerStatus.DROP);
    }
    const attributes = { 'messaging.system': 'rabbitmq', 'messaging.destination.name': message.routingKey, 'motor.job.id': reference.jobId };
    return withLogContext({ jobId: reference.jobId }, () => inSpan('processar lote', { kind: SpanKind.CONSUMER, parent: reference.traceparent, attributes }, () => this.process.execute(reference, suspend)));
  }

  private async handleDead(message: AsyncMessage): Promise<ConsumerStatus> {
    const reference = parseChunkMessage(message);
    if (!reference) return ConsumerStatus.ACK;
    return withLogContext({ jobId: reference.jobId }, async () => {
      try {
        const reason = deadReason(message);
        if (await this.store.failFromBroker(reference.chunkId, reference.jobId, reference.dispatchId, reason)) this.logger.error({ reason }, 'lote falhou em definitivo');
        return ConsumerStatus.ACK;
      } catch (err) {
        this.logger.error({ err }, 'falha do lote nao gravada; mantida na fila');
        await sleep(1_000);
        return ConsumerStatus.NACK;
      }
    });
  }
}
