import { randomUUID } from 'node:crypto';
import { Inject, Module, type BeforeApplicationShutdown, type DynamicModule, type OnApplicationBootstrap } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Redis } from 'ioredis';
import { Logger as NestPinoLogger } from 'nestjs-pino';
import { Connection } from 'rabbitmq-client';
import { need, type Env } from '../config/env.js';
import { createEgressPolicy } from '../modules/catalog/catalog.module.js';
import { ExecutorClient } from '../modules/jobs/infra/executor-client.js';
import { JobSchedulerStore } from '../modules/jobs/infra/job-scheduler-store.js';
import { JobSupervisor } from '../modules/jobs/job-supervisor.js';
import { createJobStore } from '../modules/jobs/jobs.module.js';
import { LocalRunner } from '../modules/jobs/local/local-runner.js';
import { ProcessChunk } from '../modules/jobs/process-chunk.js';
import { Metrics } from '../modules/observability/metrics.js';
import { Retention } from '../modules/retention/retention.js';
import { BrokerModule } from '../shared/broker/broker.module.js';
import { CircuitBreaker } from '../shared/circuit/circuit-breaker.js';
import { CoreModule } from '../shared/core.module.js';
import { SecretBox } from '../shared/crypto/secret-box.js';
import { Database } from '../shared/db/database.js';
import { DatabaseModule } from '../shared/db/database.module.js';
import { SecureHttpClient } from '../shared/egress/http-client.js';
import type { Logger } from '../shared/logger.js';
import { RedisModule } from '../shared/redis.module.js';
import { ENV, LOGGER } from '../shared/tokens.js';
import { runEntrypoint, type Runtime } from './bootstrap.js';

export class JobWorker {
  constructor(
    private readonly supervisor: JobSupervisor,
    private readonly local: LocalRunner,
    private readonly retention: Retention,
    private readonly http: SecureHttpClient,
  ) {}

  start(): void {
    this.supervisor.start();
    this.retention.start();
  }

  async stop(): Promise<void> {
    await Promise.all([this.supervisor.stop(), this.retention.stop()]);
    await this.local.stop();
    await this.http.close();
  }
}

export function createJobWorker(env: Env, db: Database, redis: Redis, connection: Connection, metrics: Metrics, logger: Logger): JobWorker {
  const store = createJobStore(db, metrics, logger);
  const scheduler = new JobSchedulerStore(db, env.JOB_LOCAL_CONCURRENCY);
  const http = new SecureHttpClient(createEgressPolicy(env));
  const local = new LocalRunner(store, metrics, logger, env.JOB_LOCAL_LEASE_MS);
  const circuit = new CircuitBreaker(redis, randomUUID(), {
    failureThreshold: env.JOB_CIRCUIT_FAILURE_THRESHOLD,
    cooldownMs: env.CIRCUIT_COOLDOWN_MS,
    maxCooldownMs: env.CIRCUIT_MAX_COOLDOWN_MS,
  });
  const process = new ProcessChunk(store, scheduler, new ExecutorClient(db, new SecretBox(need(env, 'ENCRYPTION_KEYS')), http), local, circuit, metrics, logger, {
    marginMs: env.WORKER_LEASE_MARGIN_MS,
    localMs: env.JOB_LOCAL_LEASE_MS,
  });
  const supervisor = new JobSupervisor(connection, db, store, scheduler, process, circuit, metrics, logger, { syncMs: env.JOB_SYNC_MS, probeTtlMs: Math.max(env.JOB_SYNC_MS * 5, 5_000) });
  return new JobWorker(supervisor, local, new Retention(db, logger, { payloadDays: env.RETENTION_PAYLOAD_DAYS, outboxDays: env.RETENTION_OUTBOX_DAYS }), http);
}

@Module({
  providers: [{ provide: JobWorker, inject: [ENV, Database, Redis, Connection, Metrics, LOGGER], useFactory: (...args: Parameters<typeof createJobWorker>) => createJobWorker(...args) }],
})
class JobWorkerModule implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(@Inject(JobWorker) private readonly worker: JobWorker) {}

  static forRoot(runtime: Runtime): DynamicModule {
    return { module: JobWorkerModule, imports: [CoreModule.forRoot(runtime), DatabaseModule, RedisModule, BrokerModule] };
  }
  onApplicationBootstrap(): void {
    this.worker.start();
  }
  async beforeApplicationShutdown(): Promise<void> {
    await this.worker.stop();
  }
}

if (import.meta.main) {
  await runEntrypoint('job-worker', async (runtime) => {
    const app = await NestFactory.createApplicationContext(JobWorkerModule.forRoot(runtime), { bufferLogs: true });
    app.useLogger(app.get(NestPinoLogger));
    const [broker, db] = [app.get(Connection), app.get(Database)];
    return {
      app,
      checks: [
        { name: 'postgres', check: () => db.ping() },
        { name: 'rabbitmq', check: () => broker.onConnect(1_500) },
      ],
    };
  });
}
