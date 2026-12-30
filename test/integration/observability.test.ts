import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StateMetrics } from '../../src/modules/observability/state-metrics.js';
import { createRegistry } from '../../src/modules/observability/metrics.js';
import type { Database } from '../../src/shared/db/database.js';
import { createLogger } from '../../src/shared/logger.js';
import { startTracing } from '../../src/shared/tracing.js';
import { startDestination } from './support/destination.js';
import { startEngine, type TestEngine } from './support/engine.js';
import { jobsOf, startExecutor } from './support/executor.js';
import { eventually } from './support/wait.js';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('observabilidade', () => {
  const exporter = new InMemorySpanExporter();
  let tracing: ReturnType<typeof startTracing>;
  let engine: TestEngine;
  let destination: Awaited<ReturnType<typeof startDestination>>;
  beforeAll(async () => {
    tracing = startTracing({ service: 'teste', ratio: 1, processors: [new SimpleSpanProcessor({ exporter })] });
    engine = await startEngine();
    destination = await startDestination(() => ({ status: 200 }));
  });
  afterAll(async () => {
    await engine.close();
    await destination.close();
    await tracing.shutdown();
  });
  const spansOf = (traceId: string) => exporter.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId);

  it('um unico trace vai da requisicao do cliente ate o destino', async () => {
    await engine.startRelay();
    await engine.startWorker();
    const { event } = await engine.route({ url: destination.url });
    const response = await engine.api.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${engine.token}`, 'idempotency-key': 'trace-1', traceparent: `00-${TRACE}-00f067aa0ba902b7-01` },
      payload: event('A'),
    });
    expect(response.statusCode).toBe(202);
    await eventually(() => Promise.resolve(spansOf(TRACE)), (s) => s.length >= 4);
    const spans = new Map(spansOf(TRACE).map((s) => [s.name, s]));
    expect([...spans.keys()].sort()).toEqual(['POST', 'POST /v1/events', 'entregar', 'publicar']);
    // Cada etapa e filha da anterior, mesmo passando por banco, fila e outro processo.
    const chain = ['POST /v1/events', 'publicar', 'entregar', 'POST'].map((n) => spans.get(n)!);
    expect(chain.map((s) => s.parentSpanContext?.spanId)).toEqual(['00f067aa0ba902b7', ...chain.slice(0, 3).map((s) => s.spanContext().spanId)]);
    const received = destination.received[0]!.headers['traceparent'];
    expect(received).toBe(`00-${TRACE}-${chain[3]!.spanContext().spanId}-01`);
    // Trace nao carrega payload nem credencial.
    const attributes = JSON.stringify(spansOf(TRACE).map((s) => s.attributes));
    expect(attributes).not.toMatch(/whsec_|Bearer|cloudevents|specversion/);
  });

  it('health nao gera trace', async () => {
    const before = exporter.getFinishedSpans().length;
    await engine.api.inject({ method: 'GET', url: '/health/ready' });
    expect(exporter.getFinishedSpans().slice(before).filter((s) => s.name.includes('health'))).toEqual([]);
  });

  it('metricas de estado refletem outbox, fila bloqueada, espera e sem destino, sem label de alta cardinalidade', async () => {
    const other = await startEngine();
    const { destinations: [d], event } = await other.route({ name: 'erp-metricas' });
    const ids = [await other.publish(event('CHAVE-SECRETA')), await other.publish(event('CHAVE-SECRETA'))];
    await other.route();
    const [first] = await other.deliveries(d!.id);
    await other.db.client.$executeRaw`UPDATE streams SET blocked_at = now() WHERE destination_id = ${d!.id}::uuid`;
    await other.db.client.$executeRaw`UPDATE deliveries SET status = 'DEAD' WHERE id = ${first!.id}::uuid`;
    await other.db.client.$executeRaw`UPDATE outbox SET created_at = now() - interval '90 seconds'`;
    const registry = createRegistry('api');
    new StateMetrics(registry, other.db, createLogger('teste', 'silent'));
    const text = await registry.metrics();
    const value = (line: string) => Number(text.split('\n').find((l) => l.startsWith(line))?.split(' ').at(-1));
    expect(value('motor_outbox_oldest_seconds')).toBeGreaterThanOrEqual(90);
    expect(value('motor_outbox_pending')).toBe(1);
    expect(text).toMatch(/motor_streams_blocked\{destination="erp-metricas",service="api"\} 1/);
    expect(text).toMatch(/motor_deliveries\{destination="erp-metricas",status="DEAD",service="api"\} 1/);
    expect(text).toMatch(/motor_deliveries\{destination="erp-metricas",status="WAITING",service="api"\} 1/);
    expect(text).toMatch(/motor_delivery_waiting_oldest_seconds\{destination="erp-metricas",service="api"\} \d/);
    expect(text).toMatch(/motor_state_metrics_failed\{service="api"\} 0/);
    for (const secret of [...ids, first!.id, 'CHAVE-SECRETA']) expect(text).not.toContain(secret);
    await other.close();

    const broken = createRegistry('api');
    const down = { client: { $queryRaw: () => Promise.reject(new Error('sem conexao')) } } as unknown as Database;
    new StateMetrics(broken, down, createLogger('teste', 'silent'));
    expect(await broken.metrics()).toMatch(/motor_state_metrics_failed\{service="api"\} 1/);
  });

  it('lotes de um job continuam o trace de quem o iniciou', async () => {
    await engine.startJobWorker();
    const executor = await startExecutor(engine, { chunks: 2 });
    const jobs = jobsOf(engine);
    const definition = await jobs.define({ destinationId: executor.destinationId });
    const id = await jobs.start(definition);
    await jobs.until(id, 'COMPLETED');
    const { traceparent } = await engine.db.client.job.findUniqueOrThrow({ where: { id } });
    const traceId = traceparent!.split('-')[1]!;
    // plan + 2 lotes + finalize
    expect(executor.calls.map((c) => String(c.request.headers['traceparent']).split('-')[1])).toEqual(Array.from({ length: 4 }, () => traceId));
    await eventually(() => Promise.resolve(spansOf(traceId).filter((s) => s.name === 'processar lote')), (s) => s.length === 4);
    await executor.close();
  });
});
