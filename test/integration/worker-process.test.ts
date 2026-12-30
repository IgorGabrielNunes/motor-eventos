import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDestination } from './support/destination.js';
import { startEngine, type TestEngine } from './support/engine.js';
import { startProcess } from './support/process.js';
import { eventually } from './support/wait.js';

describe('ciclo de vida do processo worker', () => {
  let engine: TestEngine;
  beforeAll(async () => {
    engine = await startEngine();
    await engine.startRelay();
  });
  afterAll(() => engine.close());
  const worker = () => startProcess('worker', { ...engine.api.vars, RABBITMQ_URL: engine.broker.worker });

  it('SIGKILL no meio da entrega: outro worker reprocessa', async () => {
    let calls = 0;
    const server = await startDestination(() => ({ status: 200, delayMs: ++calls === 1 ? 900 : 0 }));
    const { destinations: [d], event } = await engine.route({ url: server.url, timeoutMs: 1_000 });
    const victim = worker();
    await engine.publish(event('A'));
    await engine.publish(event('A'));
    await eventually(() => server.received, (r) => r.length === 1);
    await victim.kill();
    expect((await engine.deliveries(d!.id))[0]!.status).toBe('DELIVERING');
    const survivor = worker();
    const rows = await eventually(() => engine.deliveries(d!.id), (r) => r.every((x) => x.status === 'DELIVERED'));
    expect(rows[0]!.attempts).toBe(2);
    expect(server.received.map((r) => r.sequence)).toEqual([1, 1, 2]);
    expect(server.received[0]!.webhookId).toBe(server.received[1]!.webhookId);
    expect(await survivor.terminate()).toBe(0);
    await server.close();
  });

  it('SIGTERM conclui a entrega em andamento antes de sair', async () => {
    const server = await startDestination(() => ({ status: 200, delayMs: 800 }));
    const { destinations: [d], event } = await engine.route({ url: server.url });
    const process = worker();
    await engine.publish(event('A'));
    await eventually(() => server.received, (r) => r.length === 1);
    expect(await process.terminate()).toBe(0);
    const [delivery] = await engine.deliveries(d!.id);
    expect(delivery).toMatchObject({ status: 'DELIVERED', attempts: 1 });
    expect(server.received).toHaveLength(1);
    await server.close();
  });
});
