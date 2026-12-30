import { Connection } from 'rabbitmq-client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRelay } from '../../src/entrypoints/relay.js';
import { Metrics } from '../../src/modules/observability/metrics.js';
import { OutboxStore } from '../../src/modules/outbox/infra/outbox-store.js';
import type { Relay } from '../../src/modules/outbox/relay.js';
import { createBroker } from '../../src/shared/broker/broker.module.js';
import { deliveryQueue } from '../../src/shared/broker/names.js';
import { startApi, type TestApi } from './support/api.js';
import { createVhost } from './support/broker.js';
import { runtimeFor } from './support/env.js';
import { buildEvent, TITULO, TITULO_SCHEMA } from './support/events.js';
import { eventually } from './support/wait.js';

describe('relay', () => {
  let api: TestApi;
  let broker: Awaited<ReturnType<typeof createVhost>>;
  let admin: Connection;
  let destinationId: string;
  let token: string;
  let sequence = 0;
  const cleanup: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    broker = await createVhost();
    api = await startApi({ RABBITMQ_URL: broker.relay, OUTBOX_LEASE_MS: '1000', OUTBOX_PUBLISH_TIMEOUT_MS: '500' });
    admin = new Connection(broker.admin);
    await api.catalog.registerEventType('t', { name: TITULO, version: '1', schema: TITULO_SCHEMA });
    destinationId = (await api.catalog.createDestination('t', { name: 'd', url: 'http://localhost/x', orderingMode: 'UNORDERED' })).destination.id;
    await api.catalog.createSubscription('t', { eventType: TITULO, version: '1', destinationId });
    token = (await api.login({})).token;
  });
  afterEach(async () => {
    for (const fn of cleanup.splice(0)) await fn();
    await admin.queuePurge({ queue: deliveryQueue(destinationId) });
  });
  afterAll(async () => {
    await admin.close();
    await api.close();
  });

  async function newRelay(store?: OutboxStore): Promise<{ relay: Relay; connection: Connection; metrics: Metrics }> {
    const { env, logger, registry } = runtimeFor('relay', api.vars);
    const metrics = new Metrics(registry);
    const connection = createBroker(env.RABBITMQ_URL!, 'teste', logger);
    await connection.onConnect();
    const relay = createRelay(env, api.db, connection, metrics, logger, store);
    cleanup.push(async () => {
      await relay.stop();
      await connection.close();
    });
    return { relay, connection, metrics };
  }
  const publish = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const response = await api.inject({ method: 'POST', url: '/v1/events', headers: { authorization: `Bearer ${token}`, 'idempotency-key': `r-${++sequence}` }, payload: buildEvent() });
      expect(response.statusCode).toBe(202);
    }
  };
  const pending = () => api.db.client.outbox.count({ where: { publishedAt: null } });
  const queued = async () => (await admin.queueDeclare({ queue: deliveryQueue(destinationId), passive: true })).messageCount;

  it('publica so a referencia, persistente, e marca QUEUED', async () => {
    const { relay } = await newRelay();
    relay.start();
    await publish(1);
    await eventually(pending, (n) => n === 0);
    const message = await eventually(() => admin.basicGet({ queue: deliveryQueue(destinationId), noAck: true }), Boolean);
    const delivery = await api.db.client.delivery.findFirstOrThrow({ orderBy: { id: 'desc' } });
    expect(delivery.status).toBe('QUEUED');
    expect(message).toMatchObject({ durable: true, messageId: delivery.dispatchId, body: { deliveryId: delivery.id, messageId: delivery.messageId, traceparent: null } });
    expect(Object.keys((message as { body: object }).body)).toHaveLength(3);
  });

  it('duas replicas publicam cada item uma vez', async () => {
    const [a, b] = [await newRelay(), await newRelay()];
    await publish(300);
    a.relay.start();
    b.relay.start();
    await eventually(pending, (n) => n === 0);
    expect(await eventually(queued, (n) => n >= 300)).toBe(300);
  });

  it('mensagem nao roteavel nao e marcada como publicada, conta metrica e se recupera', async () => {
    const { relay, metrics } = await newRelay();
    await publish(1);
    await relay.tick();
    await admin.queueDelete({ queue: deliveryQueue(destinationId) });
    await publish(1);
    await relay.tick();
    expect(await pending()).toBe(1);
    expect((await metrics.outboxUnroutable.get()).values[0]!.value).toBe(1);
    expect((await api.db.client.outbox.findFirstOrThrow({ where: { publishedAt: null } })).lastError).toMatch(/nao roteavel/);
    relay.start();
    await eventually(pending, (n) => n === 0);
    expect(await eventually(queued, (n) => n >= 1)).toBe(1);
  });

  it('relay morto entre o confirm e o UPDATE: o lease vence e outro publica de novo', async () => {
    class DiesAfterConfirm extends OutboxStore {
      override markPublished(): Promise<void> {
        return Promise.reject(new Error('processo morto'));
      }
    }
    await publish(3);
    const dying = await newRelay(new DiesAfterConfirm(api.db));
    await expect(dying.relay.tick()).rejects.toThrow('processo morto');
    expect(await pending()).toBe(3);
    const survivor = await newRelay();
    expect(await survivor.relay.tick()).toBe(false);
    expect(await pending()).toBe(3); // ainda sob lease do morto
    survivor.relay.start();
    await eventually(pending, (n) => n === 0);
    expect(await eventually(queued, (n) => n >= 6)).toBe(6);
  });

  it('marcar como publicado nao regride entrega que o worker ja concluiu', async () => {
    await publish(1);
    const delivery = await api.db.client.delivery.findFirstOrThrow({ orderBy: { id: 'desc' } });
    await api.db.client.delivery.update({ where: { id: delivery.id }, data: { status: 'DELIVERED' } });
    await new OutboxStore(api.db).markPublished([delivery.dispatchId!]);
    expect((await api.db.client.delivery.findUniqueOrThrow({ where: { id: delivery.id } })).status).toBe('DELIVERED');
  });

  it('worker nao tem permissao de publicar nem de declarar fila', async () => {
    const connection = new Connection(broker.worker);
    connection.on('error', () => undefined);
    await expect(connection.queueDeclare({ queue: 'dlv.invasor' })).rejects.toThrow(/ACCESS_REFUSED/);
    const publisher = connection.createPublisher({ confirm: true });
    await expect(publisher.send({ exchange: 'motor.deliveries', routingKey: 'x' }, 'x')).rejects.toThrow(/ACCESS_REFUSED/);
    await connection.close();
  });
});
