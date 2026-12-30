import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EgressPolicy } from '../../src/shared/egress/policy.js';
import { SecureHttpClient } from '../../src/shared/egress/http-client.js';
import { DEAD_REDIS } from './support/api.js';
import { hasValidSignature, startDestination } from './support/destination.js';
import { startEngine, type TestEngine } from './support/engine.js';
import { eventually } from './support/wait.js';

type Destination = Awaited<ReturnType<typeof startDestination>>;
const servers: Destination[] = [];
const serve = async (...args: Parameters<typeof startDestination>) => {
  const server = await startDestination(...args);
  servers.push(server);
  return server;
};
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

describe('entrega', () => {
  let engine: TestEngine;
  beforeAll(async () => {
    engine = await startEngine({}, { deliveries: { deliveryLimit: 3 } });
    await engine.startRelay();
    await engine.startWorker();
  });
  afterAll(() => engine.close());

  const statuses = async (id: string) => (await engine.deliveries(id)).map((d) => d.status);

  it('caminho feliz: assinatura valida, headers de ordem e DELIVERED', async () => {
    const server = await serve();
    const { destinations: [d], event } = await engine.route({ url: `${server.url}/hook?origem=motor` });
    const sent = event('titulo/ção', { filial: 3 });
    const messageId = await engine.publish(sent);
    await eventually(() => statuses(d!.id), (s) => s[0] === 'DELIVERED');
    const [request] = server.received;
    const [delivery] = await engine.deliveries(d!.id);
    expect(request!.path).toBe('/hook?origem=motor');
    expect(hasValidSignature(d!.secret, request!.headers, request!.body)).toBe(true);
    expect(Math.abs(Date.now() / 1000 - Number(request!.headers['webhook-timestamp']))).toBeLessThan(10);
    expect(request!.event).toEqual(JSON.parse(JSON.stringify(sent)));
    expect(request!.headers).toMatchObject({ 'webhook-id': delivery!.id, 'x-motor-message-id': messageId, 'x-motor-sequence': '1', 'x-motor-ordering-key': 'titulo/%C3%A7%C3%A3o' });
    expect(delivery).toMatchObject({ attempts: 1, history: [{ outcome: 'SUCCESS', httpStatus: 200 }] });
  });

  it('durante a rotacao assina com os dois secrets', async () => {
    const server = await serve();
    const { destinations: [d], event } = await engine.route({ url: server.url });
    const { secret } = await engine.api.catalog.updateDestination('t', d!.id, { rotateSecret: true });
    // Ate o proximo ciclo de sincronizacao o worker assina so com o secret anterior, ainda valido no destino.
    await new Promise((r) => setTimeout(r, 400));
    await engine.publish(event('A'));
    await eventually(() => server.received, (r) => r.length === 1);
    const { headers, body } = server.received[0]!;
    expect([d!.secret, secret!].map((s) => hasValidSignature(s, headers, body))).toEqual([true, true]);
  });

  it('500 constante: tentativas espacadas com o mesmo webhook-id e DEAD via DLQ', async () => {
    const server = await serve(() => ({ status: 500, body: '{"erro":"x","senha":"abc"}' }));
    const { destinations: [d], event } = await engine.route({ url: server.url });
    await engine.publish(event('A'));
    await eventually(() => statuses(d!.id), (s) => s[0] === 'DEAD');
    expect(server.received).toHaveLength(4); // limite 3 = primeira tentativa + 3 reentregas
    expect(new Set(server.received.map((r) => r.webhookId)).size).toBe(1);
    const gaps = server.received.slice(1).map((r, i) => r.at - server.received[i]!.at);
    for (const [i, expected] of [200, 400, 600].entries()) expect(gaps[i]).toBeGreaterThanOrEqual(expected - 50);
    const [delivery] = await engine.deliveries(d!.id);
    expect(delivery).toMatchObject({ attempts: 4, lastError: 'tentativas esgotadas | HTTP 500' });
    expect(delivery!.history[0]!.responseSnippet).not.toContain('abc');
  });

  it.each<[string, number, Record<string, string>]>([
    ['400', 400, {}],
    ['redirect 302', 302, { location: 'http://169.254.169.254/' }],
  ])('%s vira DEAD na primeira tentativa', async (_, status, headers) => {
    const server = await serve(() => ({ status, headers }));
    const { destinations: [d], event } = await engine.route({ url: server.url });
    await engine.publish(event('A'));
    await eventually(() => statuses(d!.id), (s) => s[0] === 'DEAD');
    expect(server.received).toHaveLength(1);
  });

  it('timeout e temporario e respeita o prazo do destino', async () => {
    let calls = 0;
    const server = await serve(() => ({ status: 200, delayMs: ++calls === 1 ? 5_000 : 0 }));
    const { destinations: [d], event } = await engine.route({ url: server.url, timeoutMs: 300 });
    await engine.publish(event('A'));
    await eventually(() => statuses(d!.id), (s) => s[0] === 'DELIVERED');
    const [delivery] = await engine.deliveries(d!.id);
    expect(delivery!.history.map((h) => [h.outcome, h.error])).toEqual([['TEMPORARY', 'timeout'], ['SUCCESS', null]]);
    expect(delivery!.history[0]!.durationMs).toBeLessThan(1_000);
  });

  it('destino travado nao atrasa os demais', async () => {
    const stuck = await serve(() => ({ status: 200, delayMs: 60_000 }));
    const healthy = await serve();
    const { destinations: [, ok], event } = await engine.route({ url: stuck.url, timeoutMs: 20_000 }, { url: healthy.url });
    const start = Date.now();
    for (let i = 0; i < 30; i++) await engine.publish(event(`K${i}`));
    await eventually(() => statuses(ok!.id), (s) => s.length === 30 && s.every((x) => x === 'DELIVERED'), 5_000);
    expect(Date.now() - start).toBeLessThan(5_000);
    for (const s of servers) s.state.reply = () => ({ status: 200 });
    await stuck.close(); // libera as conexoes presas
    servers.splice(servers.indexOf(stuck), 1);
  });

  it('retry nao fura a fila: a chave A espera, a chave B segue', async () => {
    let failures = 2;
    const server = await serve((r) => ({ status: r.event.partitionkey === 'A' && r.sequence === 1 && failures-- > 0 ? 500 : 200 }));
    const { destinations: [d], event } = await engine.route({ url: server.url });
    for (const key of ['A', 'A', 'B']) await engine.publish(event(key));
    await eventually(() => statuses(d!.id), (s) => s.length === 3 && s.every((x) => x === 'DELIVERED'));
    const order = server.received.map((r) => `${r.event.partitionkey}${r.sequence}`);
    expect(order.filter((o) => o.startsWith('A'))).toEqual(['A1', 'A1', 'A1', 'A2']);
    expect(order.indexOf('B1')).toBeLessThan(order.lastIndexOf('A1'));
  });

  it('STRICT nunca tem duas entregas simultaneas', async () => {
    const server = await serve(() => ({ status: 200, delayMs: 20 }));
    const { destinations: [d], event } = await engine.route({ url: server.url, orderingMode: 'STRICT', concurrency: 10 });
    await Promise.all(Array.from({ length: 25 }, (_, i) => engine.publish(event(`K${i}`))));
    await eventually(() => statuses(d!.id), (s) => s.length === 25 && s.every((x) => x === 'DELIVERED'));
    expect(server.state.maxActive).toBe(1);
    expect(server.received.map((r) => r.sequence)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  });

  it('pausar, retomar e alterar o destino valem sem restart', async () => {
    const [old, next] = [await serve(), await serve()];
    const { destinations: [d], event } = await engine.route({ url: old.url });
    await engine.publish(event('A'));
    await eventually(() => old.received, (r) => r.length === 1);
    await engine.api.catalog.setDestinationStatus('t', d!.id, 'PAUSED');
    await engine.publish(event('A'));
    await new Promise((r) => setTimeout(r, 700));
    expect(old.received).toHaveLength(1);
    expect((await engine.deliveries(d!.id))[1]!.attempts).toBe(0);
    await engine.api.catalog.updateDestination('t', d!.id, { url: next.url });
    await engine.api.catalog.setDestinationStatus('t', d!.id, 'ACTIVE');
    await eventually(() => next.received, (r) => r.length === 1);
    expect(old.received).toHaveLength(1);
  });
});

describe('circuit breaker', () => {
  it.each([['com Redis', {}], ['sem Redis', { REDIS_URL: DEAD_REDIS }]])('queda longa acumula na fila em vez de esgotar tentativas (%s)', async (_, vars) => {
    const engine = await startEngine({ CIRCUIT_FAILURE_THRESHOLD: '3', CIRCUIT_COOLDOWN_MS: '1500', CIRCUIT_MAX_COOLDOWN_MS: '1500', ...vars }, { deliveries: { deliveryLimit: 5 } });
    try {
      let up = false;
      const server = await serve(() => ({ status: up ? 200 : 503 }));
      await engine.startRelay();
      const { metrics } = await engine.startWorker();
      const { destinations: [d], event } = await engine.route({ url: server.url, concurrency: 3 });
      for (let i = 0; i < 40; i++) await engine.publish(event(`K${i}`));
      await eventually(async () => (await metrics.circuitOpened.get()).values[0]?.value ?? 0, (v) => v >= 1);
      await new Promise((r) => setTimeout(r, 4_000)); // varios ciclos de sonda com o destino fora
      const attempts = server.received.length;
      expect(attempts).toBeLessThan(15);
      expect((await engine.deliveries(d!.id)).filter((x) => x.status === 'DEAD')).toHaveLength(0);
      up = true;
      await eventually(() => engine.deliveries(d!.id), (rows) => rows.every((r) => r.status === 'DELIVERED'), 15_000);
    } finally {
      await engine.close();
    }
  });
});

describe('protecao contra SSRF na conexao', () => {
  it('valida o IP resolvido, nao o nome', async () => {
    const server = await serve();
    const port = new URL(server.url).port;
    // localhost esta liberado por nome, mas resolve para loopback, que a politica nao permite.
    const client = new SecureHttpClient(new EgressPolicy({ hosts: ['localhost'], cidrs: ['10.0.0.0/8'], allowLoopback: false }));
    const post = (host: string) => client.post({ url: `http://${host}:${port}/`, headers: {}, body: '{}', timeoutMs: 1000, maxResponseBytes: 100 });
    await expect(post('localhost')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    await expect(post('127.0.0.1')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    await expect(post('[::1]')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(server.received).toHaveLength(0);
    await client.close();
  });
});
