import { randomUUID } from 'node:crypto';
import { Inject, Module, type BeforeApplicationShutdown, type DynamicModule, type OnApplicationBootstrap } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Redis } from 'ioredis';
import { Logger as NestPinoLogger } from 'nestjs-pino';
import { Connection } from 'rabbitmq-client';
import { need, type Env } from '../config/env.js';
import { createEgressPolicy } from '../modules/catalog/catalog.module.js';
import { DeadLetterConsumer } from '../modules/delivery/dead-letter-consumer.js';
import { DeliverMessage } from '../modules/delivery/deliver-message.js';
import { DestinationSupervisor } from '../modules/delivery/destination-supervisor.js';
import { DeliveryStore } from '../modules/delivery/infra/delivery-store.js';
import { HttpDeliveryAdapter } from '../modules/delivery/infra/http-delivery-adapter.js';
import { Metrics } from '../modules/observability/metrics.js';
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

/** Conjunto consumidor completo; o encerramento segue a ordem consumo -> entregas em voo -> conexoes HTTP. */
export class DeliveryWorker {
  constructor(
    private readonly supervisor: DestinationSupervisor,
    private readonly deadLetters: DeadLetterConsumer,
    private readonly http: SecureHttpClient,
  ) {}

  start(): void {
    this.supervisor.start();
    this.deadLetters.start();
  }

  async stop(): Promise<void> {
    await Promise.all([this.supervisor.stop(), this.deadLetters.stop()]);
    await this.http.close();
  }
}

export function createDeliveryWorker(env: Env, db: Database, redis: Redis, connection: Connection, metrics: Metrics, logger: Logger): DeliveryWorker {
  const store = new DeliveryStore(db);
  const http = new SecureHttpClient(createEgressPolicy(env));
  const circuit = new CircuitBreaker(redis, randomUUID(), {
    failureThreshold: env.CIRCUIT_FAILURE_THRESHOLD,
    cooldownMs: env.CIRCUIT_COOLDOWN_MS,
    maxCooldownMs: env.CIRCUIT_MAX_COOLDOWN_MS,
  });
  const deliver = new DeliverMessage(store, new HttpDeliveryAdapter(http), circuit, metrics, logger, env.WORKER_LEASE_MARGIN_MS);
  const supervisor = new DestinationSupervisor(connection, db, new SecretBox(need(env, 'ENCRYPTION_KEYS')), circuit, deliver, metrics, logger, {
    syncMs: env.WORKER_SYNC_MS,
    // Sobrevive a alguns ciclos perdidos, mas libera a sonda logo se o processo morrer.
    probeTtlMs: env.WORKER_SYNC_MS * 5,
  });
  return new DeliveryWorker(supervisor, new DeadLetterConsumer(connection, store, metrics, logger), http);
}

@Module({
  providers: [{ provide: DeliveryWorker, inject: [ENV, Database, Redis, Connection, Metrics, LOGGER], useFactory: (...args: Parameters<typeof createDeliveryWorker>) => createDeliveryWorker(...args) }],
})
class WorkerModule implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(@Inject(DeliveryWorker) private readonly worker: DeliveryWorker) {}

  static forRoot(runtime: Runtime): DynamicModule {
    return { module: WorkerModule, imports: [CoreModule.forRoot(runtime), DatabaseModule, RedisModule, BrokerModule] };
  }
  onApplicationBootstrap(): void {
    this.worker.start();
  }
  async beforeApplicationShutdown(): Promise<void> {
    await this.worker.stop();
  }
}

if (import.meta.main) {
  await runEntrypoint('worker', async (runtime) => {
    const app = await NestFactory.createApplicationContext(WorkerModule.forRoot(runtime), { bufferLogs: true });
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
