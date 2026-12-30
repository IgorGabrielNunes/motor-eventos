import { Connection, ConsumerStatus, type AsyncMessage } from 'rabbitmq-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Topology } from '../../src/modules/outbox/infra/topology.js';
import { createVhost, management } from './support/broker.js';
import { eventually } from './support/wait.js';

/** Comprova, contra o RabbitMQ real, cada linha da tabela de retornos do handler (secao 8 da especificacao). */
describe('contrato com o RabbitMQ 4.4', () => {
  const LIMIT = 3;
  let connection: Connection;
  let vhost: string;
  beforeAll(async () => {
    const broker = await createVhost({ deliveries: { deliveryLimit: LIMIT, retryMinMs: 400, retryMaxMs: 800 } });
    vhost = broker.vhost;
    connection = new Connection(broker.admin);
  });
  afterAll(() => connection.close());

  type Seen = { at: number; count: number };
  async function run(name: string, handler: (seen: Seen[]) => ConsumerStatus, until: (seen: Seen[]) => boolean) {
    const queue = `dlv.${name}`;
    await new Topology(connection).ensureQueue(queue);
    const seen: Seen[] = [];
    const dead: AsyncMessage[] = [];
    const consumer = connection.createConsumer({ queue, queueOptions: { passive: true }, qos: { prefetchCount: 1 }, concurrency: 1 }, (message) => {
      seen.push({ at: Date.now(), count: Number(message.headers?.['x-delivery-count'] ?? 0) });
      return handler(seen);
    });
    const dlq = connection.createConsumer({ queue: 'motor.dlq', queueOptions: { passive: true } }, (message) => {
      if (message.routingKey === queue) dead.push(message);
    });
    const publisher = connection.createPublisher({ confirm: true });
    await publisher.send({ exchange: 'motor.deliveries', routingKey: queue, durable: true }, { x: 1 });
    await eventually(() => seen, until);
    return { queue, seen, dead, close: () => Promise.all([consumer.close(), dlq.close(), publisher.close()]) };
  }
  const depth = async (queue: string) => (await connection.queueDeclare({ queue, passive: true })).messageCount;

  it('ACK remove a mensagem', async () => {
    const r = await run('ack', () => ConsumerStatus.ACK, (s) => s.length === 1);
    await r.close();
    expect(await depth(r.queue)).toBe(0);
    expect(r.dead).toHaveLength(0);
  });

  it('REQUEUE (reject) conta tentativa, atrasa de forma linear com teto e esgota na DLQ', async () => {
    const r = await run('requeue', () => ConsumerStatus.REQUEUE, (s) => s.length === LIMIT + 1);
    await eventually(() => r.dead, (d) => d.length === 1);
    await r.close();
    expect(r.seen.map((s) => s.count)).toEqual([0, 1, 2, 3]);
    const gaps = r.seen.slice(1).map((s, i) => s.at - r.seen[i]!.at);
    // min(400 * n, 800)
    for (const [i, expected] of [400, 800, 800].entries()) {
      expect(gaps[i]).toBeGreaterThanOrEqual(expected - 50);
      expect(gaps[i]).toBeLessThan(expected + 400);
    }
    expect((r.dead[0]!.headers!['x-death'] as { reason: string }[])[0]!.reason).toBe('delivery_limit');
  });

  it('DROP (reject sem requeue) vai direto para a DLQ', async () => {
    const r = await run('drop', () => ConsumerStatus.DROP, (s) => s.length === 1);
    await eventually(() => r.dead, (d) => d.length === 1);
    await r.close();
    expect(r.seen).toHaveLength(1);
    expect((r.dead[0]!.headers!['x-death'] as { reason: string }[])[0]!.reason).toBe('rejected');
  });

  it('NACK devolve sem contar tentativa nem atrasar, alem do delivery-limit', async () => {
    const r = await run('nack', (seen) => (seen.length <= LIMIT * 3 ? ConsumerStatus.NACK : ConsumerStatus.ACK), (s) => s.length === LIMIT * 3 + 1);
    await r.close();
    expect(new Set(r.seen.map((s) => s.count))).toEqual(new Set([0]));
    expect(r.seen.at(-1)!.at - r.seen[0]!.at).toBeLessThan(400);
    expect(r.dead).toHaveLength(0);
  });

  it('as policies de producao foram aplicadas e a DLQ nao tem limite de entrega', async () => {
    // As estatisticas da API de gestao sao publicadas de forma assincrona.
    const policyOf = (queue: string) =>
      eventually(async () => (await management<{ effective_policy_definition?: Record<string, unknown> }>('GET', `/queues/${vhost}/${queue}`)).effective_policy_definition, (p) => p !== undefined && Object.keys(p).length > 0);
    expect(await policyOf('dlv.ack')).toMatchObject({ 'dead-letter-strategy': 'at-least-once', overflow: 'reject-publish', 'delivery-limit': LIMIT });
    expect(await policyOf('motor.dlq')).toEqual({ 'delivery-limit': -1 });
  });
});
