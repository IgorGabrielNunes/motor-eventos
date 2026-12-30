import type { Redis } from 'ioredis';
import { createRelay } from '../../../src/entrypoints/relay.js';
import { createJobWorker } from '../../../src/entrypoints/job-worker.js';
import { createDeliveryWorker } from '../../../src/entrypoints/worker.js';
import { Metrics } from '../../../src/modules/observability/metrics.js';
import type { CreateDestinationInput } from '../../../src/modules/catalog/catalog.service.js';
import { createBroker } from '../../../src/shared/broker/broker.module.js';
import { createRedis } from '../../../src/shared/redis.module.js';
import { startApi } from './api.js';
import { createVhost } from './broker.js';
import { runtimeFor, type TestVars } from './env.js';
import { buildEvent, TITULO, TITULO_SCHEMA } from './events.js';

type Retry = NonNullable<Parameters<typeof createVhost>[0]>;
export type TestEngine = Awaited<ReturnType<typeof startEngine>>;

/** API + relay no processo do teste, com broker isolado. Workers sao iniciados sob demanda. */
export async function startEngine(overrides: TestVars = {}, retry: Retry = {}, rabbit?: Parameters<typeof createVhost>[1]) {
  const broker = await createVhost(retry, rabbit);
  const api = await startApi({ RABBITMQ_URL: broker.relay, WORKER_SYNC_MS: '100', JOB_SYNC_MS: '100', JOB_CIRCUIT_FAILURE_THRESHOLD: '1000', WORKER_LEASE_MARGIN_MS: '500', CIRCUIT_FAILURE_THRESHOLD: '1000', ...overrides });
  const closers: (() => Promise<void>)[] = [];

  const connect = async (url: string) => {
    const { logger } = runtimeFor('api', api.vars);
    const connection = createBroker(url, 'teste', logger);
    await connection.onConnect();
    return connection;
  };
  const startRelay = async () => {
    const { env, logger, registry } = runtimeFor('relay', api.vars);
    const connection = await connect(broker.relay);
    const relay = createRelay(env, api.db, connection, new Metrics(registry), logger);
    relay.start();
    const stop = async () => {
      await relay.stop();
      await connection.close();
    };
    closers.push(stop);
  };
  const startWorker = async () => {
    const { env, logger, registry } = runtimeFor('worker', { ...api.vars, RABBITMQ_URL: broker.worker });
    const connection = await connect(broker.worker);
    const redis: Redis = createRedis(env.REDIS_URL, logger);
    const metrics = new Metrics(registry);
    const worker = createDeliveryWorker(env, api.db, redis, connection, metrics, logger);
    worker.start();
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      await worker.stop();
      await connection.close();
      redis.disconnect();
    };
    closers.push(stop);
    return { stop, metrics };
  };

  const startJobWorker = async (extra: TestVars = {}) => {
    const { env, logger, registry } = runtimeFor('job-worker', { ...api.vars, RABBITMQ_URL: broker.jobWorker, ...extra });
    const connection = await connect(broker.jobWorker);
    const redis: Redis = createRedis(env.REDIS_URL, logger);
    const metrics = new Metrics(registry);
    const worker = createJobWorker(env, api.db, redis, connection, metrics, logger);
    worker.start();
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      await worker.stop();
      await connection.close();
      redis.disconnect();
    };
    closers.push(stop);
    return { stop, metrics };
  };

  const { token } = await api.login({ scopes: ['events:publish', 'jobs:run', 'jobs:read'] });
  let sequence = 0;
  const publish = async (event: object): Promise<string> => {
    const response = await api.inject({ method: 'POST', url: '/v1/events', headers: { authorization: `Bearer ${token}`, 'idempotency-key': `e-${++sequence}` }, payload: event });
    if (response.statusCode !== 202) throw new Error(`publish: ${response.statusCode} ${response.body}`);
    return response.json<{ messageId: string }>().messageId;
  };
  /** Destinos novos assinando um tipo exclusivo; devolve o construtor de eventos desse tipo. */
  let versions = 0;
  const route = async (...destinations: Partial<CreateDestinationInput>[]) => {
    const version = String(++versions);
    await api.catalog.registerEventType('t', { name: TITULO, version, schema: TITULO_SCHEMA });
    const created = [];
    for (const [i, input] of destinations.entries()) {
      const result = await api.catalog.createDestination('t', { name: `dest-${version}-${i}`, url: 'http://127.0.0.1:1', ...input });
      await api.catalog.createSubscription('t', { eventType: TITULO, version, destinationId: result.destination.id });
      created.push({ id: result.destination.id, name: result.destination.name, secret: result.secret });
    }
    return { destinations: created, event: (key: string, over: object = {}) => buildEvent({ dataversion: version, partitionkey: key, ...over }) };
  };
  const deliveries = (destinationId: string) => api.db.client.delivery.findMany({ where: { destinationId }, orderBy: { id: 'asc' }, include: { history: { orderBy: { id: 'asc' } } } });

  return {
    api,
    broker,
    db: api.db,
    startRelay,
    startWorker,
    startJobWorker,
    publish,
    route,
    deliveries,
    token,
    connect,
    close: async () => {
      for (const close of closers.reverse()) await close();
      await api.close();
    },
  };
}
