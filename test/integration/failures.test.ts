import { describe, expect, it } from 'vitest';
import { startDestination, type Received } from './support/destination.js';
import { startEngine } from './support/engine.js';
import { ownRabbit, ownRedis } from './support/outage.js';
import { startProcess } from './support/process.js';
import { eventually } from './support/wait.js';

const byKey = (received: Received[]) => Map.groupBy(received, (r) => r.event.partitionkey!);
/** Repeticao do mesmo webhook-id e esperada (at-least-once); o destino descarta. */
const unique = (received: Received[]) => [...new Map(received.map((r) => [r.webhookId, r])).values()];

describe('queda de dependencias', () => {
  it('RabbitMQ parado: a API segue com 202 e, na volta, tudo e entregue em ordem', async () => {
    const broker = await ownRabbit();
    const engine = await startEngine({}, {}, broker.rabbit);
    const server = await startDestination();
    await engine.startRelay();
    await engine.startWorker();
    const { destinations: [d], event } = await engine.route({ url: server.url });
    await engine.publish(event('K0'));
    await eventually(() => server.received, (r) => r.length === 1);

    await broker.stop();
    for (let i = 0; i < 30; i++) await engine.publish(event(`K${i % 3}`)); // publish falha se a resposta nao for 202
    expect((await engine.api.inject({ method: 'GET', url: '/health/ready' })).statusCode).toBe(200);
    expect(server.received).toHaveLength(1);
    // Uma por chave no outbox; as demais esperam a vez.
    expect(await engine.db.client.outbox.count({ where: { publishedAt: null } })).toBe(3);

    await broker.start();
    await eventually(() => engine.deliveries(d!.id), (r) => r.length === 31 && r.every((x) => x.status === 'DELIVERED'), 60_000);
    for (const [key, list] of byKey(unique(server.received))) expect(list.map((r) => r.sequence)).toEqual(Array.from({ length: key === 'K0' ? 11 : 10 }, (_, i) => i + 1));
    await engine.close();
    await server.close();
    await broker.remove();
  }, 150_000);

  it('Redis parado com tudo em andamento: token, ingestao e entrega continuam', async () => {
    const redis = await ownRedis();
    const engine = await startEngine({ REDIS_URL: redis.url });
    const server = await startDestination();
    await engine.startRelay();
    await engine.startWorker();
    const { destinations: [d], event } = await engine.route({ url: server.url });
    await engine.publish(event('A'));
    await eventually(() => server.received, (r) => r.length === 1);

    await redis.stop();
    const login = await engine.api.login({ scopes: ['events:publish'] });
    expect(login.token).toBeTruthy();
    for (let i = 0; i < 10; i++) await engine.publish(event('A'));
    await eventually(() => engine.deliveries(d!.id), (r) => r.length === 11 && r.every((x) => x.status === 'DELIVERED'));

    await redis.start();
    await engine.publish(event('A'));
    await eventually(() => engine.deliveries(d!.id), (r) => r.length === 12 && r.every((x) => x.status === 'DELIVERED'));
    expect(unique(server.received).map((r) => r.sequence)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    await engine.close();
    await server.close();
    await redis.remove();
  }, 120_000);
});

describe('ordem sob falha', () => {
  it('1.000 eventos em 20 chaves, 3 workers, 2 relays, 500 aleatorio e processos mortos no meio', async () => {
    const KEYS = 20;
    const PER_KEY = 50;
    const engine = await startEngine({}, { deliveries: { deliveryLimit: 50, retryMinMs: 50, retryMaxMs: 200 } });
    const seed = Date.now() % 100_000;
    let state = seed;
    const random = () => ((state = (state * 1_103_515_245 + 12_345) % 2_147_483_648), state / 2_147_483_648);
    const accepted: Received[] = [];
    let failures = 0;
    const active = new Map<string, number>();
    let overlap = 0;
    const server = await startDestination(async (request) => {
      const key = request.event.partitionkey!;
      const running = (active.get(key) ?? 0) + 1;
      active.set(key, running);
      if (running > 1) overlap++;
      await new Promise((r) => setTimeout(r, 5));
      active.set(key, running - 1);
      if (random() < 0.1) {
        failures++;
        return { status: 500 };
      }
      accepted.push(request);
      return { status: 200 };
    });
    const { destinations: [d], event } = await engine.route({ url: server.url, concurrency: 10, timeoutMs: 1_000 });
    const relays = [1, 2].map(() => startProcess('relay', engine.api.vars));
    const workers = [1, 2, 3].map(() => startProcess('worker', { ...engine.api.vars, RABBITMQ_URL: engine.broker.worker }));

    const publishing = Promise.all(
      Array.from({ length: KEYS }, async (_, k) => {
        for (let n = 1; n <= PER_KEY; n++) await engine.publish(event(`chave-${k}`, { data: { tituloId: n } }));
      }),
    );
    await eventually(() => accepted.length, (n) => n >= 200, 60_000);
    await workers[0]!.kill();
    await relays[0]!.kill();
    expect(accepted.length).toBeLessThan(900); // a morte precisa acontecer com trabalho em andamento
    await publishing;
    const rows = await eventually(() => engine.db.client.delivery.groupBy({ by: ['status'], where: { destinationId: d!.id }, _count: true }), (r) => r.length === 1 && r[0]!.status === 'DELIVERED', 90_000);
    expect(rows[0]!._count).toBe(KEYS * PER_KEY);

    const keys = byKey(unique(accepted));
    expect(keys.size).toBe(KEYS);
    const expected = Array.from({ length: PER_KEY }, (_, i) => i + 1);
    for (const [key, list] of keys) {
      expect(list.map((r) => r.event.data['tituloId']), `${key}, semente ${seed}`).toEqual(expected);
      expect(list.map((r) => r.sequence)).toEqual(expected);
    }
    expect(failures).toBeGreaterThan(50);
    expect(overlap).toBe(0);
    for (const p of [...workers.slice(1), relays[1]!]) expect(await p.terminate()).toBe(0);
    await engine.close();
    await server.close();
  }, 180_000);
});
