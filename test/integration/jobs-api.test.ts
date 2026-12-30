import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Retention } from '../../src/modules/retention/retention.js';
import { runtimeFor } from './support/env.js';
import { startEngine, type TestEngine } from './support/engine.js';
import { jobsOf, startExecutor } from './support/executor.js';
import { startProcess } from './support/process.js';
import { eventually } from './support/wait.js';

describe('API de jobs', () => {
  let engine: TestEngine;
  let jobs: ReturnType<typeof jobsOf>;
  let destinationId: string;
  beforeAll(async () => {
    engine = await startEngine();
    jobs = jobsOf(engine);
    destinationId = (await engine.api.catalog.createDestination('t', { name: 'erp', url: 'http://127.0.0.1:1' })).destination.id;
  });
  afterAll(() => engine.close());
  const post = (token: string, key: string, payload: object) => engine.api.inject({ method: 'POST', url: '/v1/jobs', headers: { authorization: `Bearer ${token}`, 'idempotency-key': key }, payload });

  it('responde 202 com id e url; repeticao devolve o mesmo job e conteudo diferente e 409', async () => {
    const definition = await jobs.define({ destinationId, paramsSchema: { type: 'object', required: ['lista'], properties: { lista: { type: 'integer' } } } });
    const responses = await Promise.all(Array.from({ length: 10 }, () => post(engine.token, 'mesma', { definition, params: { lista: 1 } })));
    expect(new Set(responses.map((r) => r.statusCode))).toEqual(new Set([202]));
    const ids = new Set(responses.map((r) => r.json<{ jobId: string }>().jobId));
    expect(ids.size).toBe(1);
    expect(responses[0]!.json()).toEqual({ jobId: [...ids][0], status: 'PENDING', url: `/v1/jobs/${[...ids][0]}` });
    expect(responses[0]!.headers['location']).toBe(`/v1/jobs/${[...ids][0]}`);
    expect(responses.filter((r) => r.headers['idempotency-replayed'] === 'true')).toHaveLength(9);
    expect((await post(engine.token, 'mesma', { definition, params: { lista: 2 } })).statusCode).toBe(409);
    expect((await post(engine.token, 'outra', { definition, params: { lista: 'x' } })).json()).toMatchObject({ status: 422, errors: [{ path: '/lista' }] });
    expect((await post(engine.token, 'outra', { definition: 'nao.existe' })).statusCode).toBe(422);
  });

  it('cliente so inicia definicoes autorizadas e so enxerga e controla os proprios jobs', async () => {
    const definition = await jobs.define({ destinationId });
    const id = await jobs.start(definition);
    const limited = await engine.api.login({ scopes: ['jobs:run', 'jobs:read'], jobDefinitions: ['outra.*'] });
    const reader = await engine.api.login({ scopes: ['jobs:read'] });
    const admin = await engine.api.login({ scopes: ['admin'] });
    expect((await post(limited.token, 'k', { definition })).statusCode).toBe(403);
    expect((await post(reader.token, 'k', { definition })).statusCode).toBe(403);
    expect((await jobs.call('GET', `/v1/jobs/${id}`, undefined, limited.token)).statusCode).toBe(404);
    expect((await jobs.call('POST', `/v1/jobs/${id}/cancel`, {}, limited.token)).statusCode).toBe(404);
    expect((await jobs.call('GET', '/v1/jobs/nao-e-uuid')).statusCode).toBe(404);
    expect((await jobs.call('GET', `/v1/jobs/${id}`, undefined, admin.token)).statusCode).toBe(200);
    expect((await jobs.call('POST', `/v1/jobs/${id}/cancel`, {}, admin.token)).json()).toMatchObject({ status: 'CANCELLED' }); // nunca iniciou
    expect(await engine.db.client.auditLog.findFirst({ where: { targetId: id } })).toMatchObject({ action: 'job.cancel', before: { status: 'PENDING' } });
  });

  it('definicao publicada e imutavel; publicar de novo cria outra versao', async () => {
    const definition = await jobs.define({ destinationId });
    await jobs.service.registerDefinition('t', { name: definition, mode: 'CHUNKED', destinationId, paramsSchema: { type: 'object' }, maxConcurrency: 5 });
    const rows = await engine.db.client.jobDefinition.findMany({ where: { name: definition }, orderBy: { version: 'asc' } });
    expect(rows.map((r) => [r.version, r.maxConcurrency])).toEqual([[1, 2], [2, 5]]);
    await expect(engine.db.client.jobDefinition.update({ where: { id: rows[0]!.id }, data: { maxConcurrency: 9 } })).rejects.toThrow();
    expect((await jobs.get(await jobs.start(definition))).version).toBe(2);
    expect((await jobs.get(await jobs.start(definition, { version: 1 }))).version).toBe(1);
  });

  it('cadastro incoerente e recusado', async () => {
    const schema = { paramsSchema: { type: 'object' } };
    await expect(jobs.define({ ...schema, mode: 'CHUNKED' })).rejects.toMatchObject({ status: 400 });
    await expect(jobs.define({ ...schema, mode: 'ASYNC', destinationId })).rejects.toMatchObject({ status: 400 });
    await expect(jobs.define({ ...schema, mode: 'LOCAL', handler: 'constructor' })).rejects.toMatchObject({ status: 400 });
    await expect(jobs.define({ destinationId, window: { start: '25:00', end: '06:00' } })).rejects.toMatchObject({ status: 400 });
    const { id } = await engine.api.login({ scopes: ['jobs:run'] });
    await expect(jobs.define({ mode: 'ASYNC', destinationId, executorClientId: id })).rejects.toMatchObject({ status: 422 });
  });

  it('OpenAPI descreve jobs e callbacks', async () => {
    const document = (await engine.api.inject({ method: 'GET', url: '/v1/openapi.json' })).json<{ paths: object }>();
    expect(Object.keys(document.paths)).toEqual(expect.arrayContaining(['/v1/jobs', '/v1/jobs/{id}/retry-failed', '/v1/jobs/{id}/chunks/{number}/heartbeat']));
  });
});

describe('processo job-worker', () => {
  let engine: TestEngine;
  let jobs: ReturnType<typeof jobsOf>;
  beforeAll(async () => {
    engine = await startEngine({ JOB_LOCAL_LEASE_MS: '1000' }, { jobs: { retryMinMs: 100, retryMaxMs: 500 } });
    await engine.startRelay();
    jobs = jobsOf(engine);
  });
  afterAll(() => engine.close());
  const worker = () => startProcess('job-worker', { ...engine.api.vars, RABBITMQ_URL: engine.broker.jobWorker });

  it('200 lotes com falhas aleatorias e um job-worker morto no meio: resultado completo e um finalize', async () => {
    const e = await startExecutor(engine, { chunks: 200, pageSize: 60 });
    const attempts = new Map<number, number>();
    e.state.reply = (c) => {
      if (c.action !== 'execute') return undefined;
      const n = (attempts.get(c.body.chunk!) ?? 0) + 1;
      attempts.set(c.body.chunk!, n);
      // Ate duas falhas por lote, sorteadas: nunca esgota o limite de 5 reentregas.
      return { status: n <= 2 && Math.random() < 0.15 ? 500 : 200, delayMs: 15 };
    };
    const name = await jobs.define({ destinationId: e.destinationId, maxConcurrency: 10, executorMaxConcurrency: 10, chunkTimeoutMs: 1_000 });
    const [victim, survivor] = [worker(), worker()];
    const id = await jobs.start(name);
    await eventually(() => e.staging.get(id)?.size ?? 0, (n) => n >= 60);
    await victim.kill();
    const job = await eventually(() => jobs.get(id), (j) => ['COMPLETED', 'FAILED'].includes(j.status), 50_000);
    expect(job).toMatchObject({ status: 'COMPLETED', chunks: { total: 200, done: 200, failed: 0 } });
    expect(e.activated.get(id)).toEqual(Array.from({ length: 200 }, (_, i) => i));
    expect([e.count('finalize'), e.state.finalizeEffects]).toEqual([1, 1]);
    expect(await jobs.events(id)).toHaveLength(1);
    expect(await survivor.terminate()).toBe(0);
    await e.close();
  });

  it('worker morto em lote longo nao gasta as tentativas do lote', async () => {
    const e = await startExecutor(engine, { chunks: 1 });
    let first = true;
    e.state.reply = (c) => {
      if (c.action !== 'execute') return undefined;
      const delayMs = first ? 3_500 : 0;
      first = false;
      return { status: 200, delayMs };
    };
    // Lease de 4,5 s contra reentregas a cada 0,1 a 0,5 s: com requeue, o limite de 5 estouraria muito antes.
    const id = await jobs.start(await jobs.define({ destinationId: e.destinationId, chunkTimeoutMs: 4_000 }));
    const victim = worker();
    await eventually(() => e.count('execute'), (n) => n === 1);
    await victim.kill();
    const survivor = worker();
    expect(await jobs.until(id, 'COMPLETED', 'FAILED')).toMatchObject({ status: 'COMPLETED' });
    expect((await jobs.chunks(id)).find((c) => c.number === 1)!.attempts).toBe(2);
    expect(await survivor.terminate()).toBe(0);
    await e.close();
  });

  it('LOCAL roda em worker thread, informa resultado e e retomado se o processo morre', async () => {
    const name = await jobs.define({ mode: 'LOCAL', handler: 'diagnostico.cpu' });
    const victim = worker();
    const quick = await jobs.start(name, { params: { rodadas: 1000 } });
    expect(await jobs.until(quick, 'COMPLETED', 'FAILED')).toMatchObject({ status: 'COMPLETED', result: { rodadas: 1000 } });

    const long = await jobs.start(name, { params: { rodadas: 3_000_000 } });
    await eventually(() => jobs.chunks(long), (c) => c[0]?.status === 'RUNNING' && (c[0].progress ?? 0) > 0);
    await victim.kill();
    const survivor = worker();
    expect(await jobs.until(long, 'COMPLETED', 'FAILED')).toMatchObject({ status: 'COMPLETED', result: { rodadas: 3_000_000 } });
    expect((await jobs.chunks(long))[0]!.attempts).toBe(2);

    const endless = await jobs.start(name, { params: { rodadas: 1_000_000_000 } });
    await eventually(() => jobs.chunks(endless), (c) => c[0]?.status === 'RUNNING');
    await jobs.call('POST', `/v1/jobs/${endless}/cancel`);
    await jobs.until(endless, 'CANCELLED');
    expect(await survivor.terminate()).toBe(0);
  });
});

describe('retencao', () => {
  it('remove payload de mensagem concluida, preserva a que ainda pode ser entregue e manda descartar job falho', async () => {
    const engine = await startEngine();
    await engine.startRelay();
    await engine.startJobWorker();
    const jobs = jobsOf(engine);
    const { db } = engine;
    const { destinations: [d], event } = await engine.route({});
    const [done, dead, waiting, recent] = [await engine.publish(event('A')), await engine.publish(event('B')), await engine.publish(event('B')), await engine.publish(event('C'))];
    // Estados fabricados direto no banco: A entregue; B morta bloqueando o stream; a segunda de B esperando.
    await db.client.delivery.updateMany({ where: { messageId: { in: [done, recent] } }, data: { status: 'DELIVERED' } });
    await db.client.stream.updateMany({ where: { orderingKey: { in: ['A', 'C'] }, destinationId: d!.id }, data: { inFlightDeliveryId: null } });
    await db.client.delivery.updateMany({ where: { messageId: dead }, data: { status: 'DEAD' } });
    await db.client.$executeRaw`UPDATE messages SET created_at = now() - interval '40 days' WHERE id = ANY(${[done, dead, waiting]}::uuid[])`;
    await eventually(() => db.client.outbox.count({ where: { publishedAt: null } }), (n) => n === 0);
    await db.client.$executeRaw`UPDATE outbox SET published_at = now() - interval '8 days'`;

    const e = await startExecutor(engine, { chunks: 1 });
    e.state.reply = (c) => (c.action === 'execute' ? { status: 400 } : undefined);
    const job = await jobs.start(await jobs.define({ destinationId: e.destinationId }));
    await jobs.until(job, 'FAILED');
    await db.client.$executeRaw`UPDATE jobs SET finished_at = now() - interval '40 days' WHERE id = ${job}::uuid`;

    const { logger } = runtimeFor('job-worker', { ...engine.api.vars, RABBITMQ_URL: engine.broker.jobWorker });
    const totals = await new Retention(db, logger, { payloadDays: 30, outboxDays: 7 }).run();
    expect(totals).toMatchObject({ payloads: 1, discards: 1 });
    expect(totals.outbox).toBeGreaterThanOrEqual(3);
    const rows = new Map((await db.client.message.findMany()).map((m) => [m.id, m]));
    expect(rows.get(done)).toMatchObject({ data: null, type: 'financeiro.titulo.baixado', envelope: { partitionkey: 'A' } });
    expect([dead, waiting, recent].map((id) => rows.get(id)!.data === null)).toEqual([false, false, false]);
    await eventually(() => e.count('discard'), (n) => n === 1);
    await eventually(() => jobs.chunks(job), (c) => c[0]!.number === -2 && c[0]!.status === 'DONE');
    expect((await jobs.get(job)).status).toBe('FAILED');
    await engine.close();
    await e.close();
  });
});
