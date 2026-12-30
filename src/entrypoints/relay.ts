import { Inject, Module, type BeforeApplicationShutdown, type DynamicModule, type OnApplicationBootstrap } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger as NestPinoLogger } from 'nestjs-pino';
import { Connection } from 'rabbitmq-client';
import type { Env } from '../config/env.js';
import { Metrics } from '../modules/observability/metrics.js';
import { OutboxStore } from '../modules/outbox/infra/outbox-store.js';
import { Topology } from '../modules/outbox/infra/topology.js';
import { Relay } from '../modules/outbox/relay.js';
import { BrokerModule } from '../shared/broker/broker.module.js';
import { deliveryQueue, jobQueue } from '../shared/broker/names.js';
import { CoreModule } from '../shared/core.module.js';
import { Database } from '../shared/db/database.js';
import { DatabaseModule } from '../shared/db/database.module.js';
import type { Logger } from '../shared/logger.js';
import { ENV, LOGGER } from '../shared/tokens.js';
import { runEntrypoint, type Runtime } from './bootstrap.js';

export function createRelay(env: Env, db: Database, connection: Connection, metrics: Metrics, logger: Logger, store = new OutboxStore(db)): Relay {
  const expectedQueues = async () => {
    const [destinations, definitions] = await Promise.all([
      db.client.destination.findMany({ select: { id: true } }),
      db.client.jobDefinition.findMany({ select: { name: true }, distinct: ['name'] }),
    ]);
    return [...destinations.map((d) => deliveryQueue(d.id)), ...definitions.map((d) => jobQueue(d.name))];
  };
  return new Relay(connection, store, new Topology(connection), expectedQueues, metrics, logger, {
    batchSize: env.OUTBOX_BATCH_SIZE,
    leaseMs: env.OUTBOX_LEASE_MS,
    pollMs: env.OUTBOX_POLL_MS,
    publishTimeoutMs: env.OUTBOX_PUBLISH_TIMEOUT_MS,
    topologySyncMs: env.TOPOLOGY_SYNC_MS,
  });
}

@Module({ providers: [{ provide: Relay, inject: [ENV, Database, Connection, Metrics, LOGGER], useFactory: (...args: Parameters<typeof createRelay>) => createRelay(...args) }] })
class RelayModule implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(@Inject(Relay) private readonly relay: Relay) {}

  static forRoot(runtime: Runtime): DynamicModule {
    return { module: RelayModule, imports: [CoreModule.forRoot(runtime), DatabaseModule, BrokerModule] };
  }
  onApplicationBootstrap(): void {
    this.relay.start();
  }
  async beforeApplicationShutdown(): Promise<void> {
    await this.relay.stop();
  }
}

if (import.meta.main) {
  await runEntrypoint('relay', async (runtime) => {
    const app = await NestFactory.createApplicationContext(RelayModule.forRoot(runtime), { bufferLogs: true });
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
