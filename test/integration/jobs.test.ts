import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { management } from './support/broker.js';
import { startEngine, type TestEngine } from './support/engine.js';
import { jobsOf, startExecutor, type Call } from './support/executor.js';
import { eventually } from './support/wait.js';

type Executor = Awaited<ReturnType<typeof startExecutor>>;
const executors: Executor[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
afterEach(async () => {
  for (const e of executors.splice(0)) await e.close();
});

describe('jobs em lotes', () => {
  let engine: TestEngine;
  let jobs: ReturnType<typeof jobsOf>;
  beforeAll(async () => {
    engine = await startEngine({}, { jobs: { deliveryLimit: 2, retryMinMs: 100, retryMaxMs: 300 } });
    await engine.startRelay();
    await engine.startJobWorker();
    jobs = jobsOf(engine);
  });
  afterAll(() => engine.close());

  const executor = async (options?: Parameters<typeof startExecutor>[1]) => {
    const e = await startExecutor(engine, options);
    executors.push(e);
    return e;
  };
  const failing = (chunk: number, status: number) => (call: Call) => (call.action === 'execute' && call.body.chunk === chunk ? { status } : undefined);

  it('caminho feliz: plano paginado, lotes, um finalize, resultado e evento', async () => {
    const e = await executor({ chunks: 25, pageSize: 10 });
    const name = await jobs.define({ destinationId: e.destinationId, maxConcurrency: 4, executorMaxConcurrency: 4 });
    const id = await jobs.start(name, { params: { lista: 42 }, concurrencyKey: 'listapreco/42' });
    const job = await jobs.until(id, 'COMPLETED', 'FAILED');
    expect(job).toMatchObject({ status: 'COMPLETED', percent: 100, chunks: { total: 25, done: 25, failed: 0 }, result: { ativados: true }, error: null });
    expect(e.activated.get(id)).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect([e.count('plan'), e.count('execute'), e.count('finalize'), e.count('discard')]).toEqual([3, 25, 1, 0]);
    expect(e.calls.every((c) => e.signed(c.request) && c.body.params['lista'] === 42)).toBe(true);
    const [event, ...others] = await jobs.events(id);
    expect(others).toEqual([]);
    expect(event).toMatchObject({ type: 'motor.job.concluido', partitionKey: 'listapreco/42', data: { jobId: id, definition: name, status: 'COMPLETED', doneChunks: 25 } });
  });

  it('lote com falha definitiva: FAILED sem ativar nada, e retry-failed executa so o que falta', async () => {
    const e = await executor({ chunks: 6 });
    e.state.reply = failing(3, 400);
    const name = await jobs.define({ destinationId: e.destinationId, maxConcurrency: 1 });
    const id = await jobs.start(name);
    const failed = await jobs.until(id, 'FAILED');
    expect(failed).toMatchObject({ chunks: { total: 6, done: 2, failed: 1 }, error: 'lote 3: HTTP 400' });
    expect(e.count('finalize')).toBe(0);
    expect(e.activated.size).toBe(0);
    expect((await jobs.chunks(id)).map((c) => c.status)).toEqual(['DONE', 'DONE', 'DONE', 'FAILED', 'PENDING', 'PENDING', 'PENDING']);

    e.state.reply = () => undefined;
    const before = e.calls.length;
    expect((await jobs.call('POST', `/v1/jobs/${id}/retry-failed`)).statusCode).toBe(202);
    expect(await jobs.until(id, 'COMPLETED')).toMatchObject({ chunks: { total: 6, done: 6, failed: 0 }, error: null });
    expect(e.calls.slice(before).map((c) => c.body.chunk ?? c.action)).toEqual([3, 4, 5, 6, 'finalize']);
    expect((await jobs.events(id)).map((m) => m.type)).toEqual(['motor.job.falhou', 'motor.job.concluido']);
  });

  it('falha temporaria repete so aquele lote; esgotadas as tentativas o job falha', async () => {
    const e = await executor({ chunks: 3 });
    let failures = 0;
    e.state.reply = (c) => (c.action === 'execute' && c.body.chunk === 2 && failures++ < 1 ? { status: 500 } : undefined);
    const name = await jobs.define({ destinationId: e.destinationId });
    await jobs.until(await jobs.start(name), 'COMPLETED');
    expect(e.count('execute')).toBe(4);

    e.state.reply = failing(2, 500);
    const id = await jobs.start(name);
    expect((await jobs.until(id, 'FAILED')).error).toBe('lote 2: tentativas esgotadas | HTTP 500');
    expect(e.calls.filter((c) => c.body.jobId === id && c.body.chunk === 2)).toHaveLength(3); // delivery-limit 2
    expect(e.activated.has(id)).toBe(false);
  });

  it('finalize com falha: FAILED e a retomada repete so a ativacao', async () => {
    const e = await executor({ chunks: 2 });
    e.state.reply = (c) => (c.action === 'finalize' ? { status: 422 } : undefined);
    const id = await jobs.start(await jobs.define({ destinationId: e.destinationId }));
    expect((await jobs.until(id, 'FAILED')).error).toBe('finalize: HTTP 422');
    e.state.reply = () => undefined;
    await jobs.call('POST', `/v1/jobs/${id}/retry-failed`);
    await jobs.until(id, 'COMPLETED');
    expect([e.count('execute'), e.count('finalize'), e.state.finalizeEffects]).toEqual([2, 2, 1]);
  });

  it('plano sem lotes ativa mesmo assim; plano fora do contrato falha na hora', async () => {
    const empty = await executor({ chunks: 0 });
    await jobs.until(await jobs.start(await jobs.define({ destinationId: empty.destinationId })), 'COMPLETED');
    expect([empty.count('execute'), empty.count('finalize')]).toEqual([0, 1]);

    const broken = await executor();
    broken.state.reply = (c) => (c.action === 'plan' ? { status: 200, body: '<html>login</html>' } : undefined);
    const id = await jobs.start(await jobs.define({ destinationId: broken.destinationId }));
    expect((await jobs.until(id, 'FAILED')).error).toMatch(/^plan: resposta de plan invalida/);
    expect(broken.count('plan')).toBe(1);
  });

  it('respeita o limite do job e do executor, somando os jobs', async () => {
    const e = await executor({ chunks: 30 });
    const largo = await jobs.define({ destinationId: e.destinationId, maxConcurrency: 10, executorMaxConcurrency: 3 });
    const estreito = await jobs.define({ destinationId: e.destinationId, maxConcurrency: 1 });
    // Definicao nova: o consumidor so existe depois que o relay cria a fila. Um job vazio em cada uma garante que ja estao de pe.
    e.state.reply = (c) => (c.action === 'plan' ? { status: 200, body: JSON.stringify({ chunks: [], nextCursor: null }) } : undefined);
    for (const definition of [largo, estreito]) await jobs.until(await jobs.start(definition), 'COMPLETED');
    e.calls.length = 0;
    e.state.reply = (c) => (c.action === 'execute' ? { status: 200, delayMs: 60 } : undefined);
    const ids = [await jobs.start(largo), await jobs.start(estreito), await jobs.start(largo)];
    const seen: number[] = [];
    await eventually(async () => {
      const [row] = await engine.db.client.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM job_chunks c JOIN jobs j ON j.id = c.job_id JOIN job_definitions d ON d.id = j.definition_id
         WHERE d.destination_id = ${e.destinationId}::uuid AND c.status IN ('QUEUED', 'RUNNING', 'RETRYING')`;
      seen.push(row!.n);
      return Promise.all(ids.map(jobs.get));
    }, (all) => all.every((j) => j.status === 'COMPLETED'), 40_000, 10);
    expect(e.state.maxRunning).toBe(3);
    expect(Math.max(...seen)).toBeLessThanOrEqual(3);
    // Os slots sao divididos: o job estreito avancou enquanto os largos ainda tinham lotes a liberar.
    const firstFinalize = e.calls.findIndex((c) => c.action === 'finalize');
    expect(e.calls.slice(0, firstFinalize).filter((c) => c.action === 'execute' && c.body.jobId === ids[1]).length).toBeGreaterThanOrEqual(15);
  });

  it('429 reduz o limite pela metade', async () => {
    const e = await executor({ chunks: 6 });
    let once = true;
    e.state.reply = (c) => {
      if (c.action !== 'execute' || !once) return undefined;
      once = false;
      return { status: 429 };
    };
    const id = await jobs.start(await jobs.define({ destinationId: e.destinationId, maxConcurrency: 8, executorMaxConcurrency: 8 }));
    await jobs.until(id, 'COMPLETED');
    expect(await engine.db.client.jobExecutor.findUnique({ where: { destinationId: e.destinationId } })).toMatchObject({ maxConcurrency: 8, currentLimit: 4 });
  });

  it('pausa segura os lotes; retomada conclui sem repetir', async () => {
    const e = await executor({ chunks: 10 });
    e.state.reply = (c) => (c.action === 'execute' ? { status: 200, delayMs: 100 } : undefined);
    const id = await jobs.start(await jobs.define({ destinationId: e.destinationId, maxConcurrency: 2 }));
    await eventually(() => e.count('execute'), (n) => n >= 3);
    expect((await jobs.call('POST', `/v1/jobs/${id}/pause`)).json()).toMatchObject({ status: 'PAUSED' });
    await sleep(300);
    const paused = e.count('execute');
    await sleep(500);
    expect(e.count('execute')).toBe(paused);
    expect(paused).toBeLessThan(10);
    expect((await jobs.chunks(id)).filter((c) => ['QUEUED', 'RUNNING', 'RETRYING'].includes(c.status))).toEqual([]);
    expect((await jobs.call('POST', `/v1/jobs/${id}/resume`)).statusCode).toBe(202);
    await jobs.until(id, 'COMPLETED');
    expect(e.count('execute')).toBe(10);
  });

  it('cancelamento espera o lote em andamento, descarta e nao ativa', async () => {
    const e = await executor({ chunks: 10 });
    e.state.reply = (c) => (c.action === 'execute' ? { status: 200, delayMs: 200 } : undefined);
    const id = await jobs.start(await jobs.define({ destinationId: e.destinationId, maxConcurrency: 1 }));
    await eventually(() => e.count('execute'), (n) => n >= 2);
    expect((await jobs.call('POST', `/v1/jobs/${id}/cancel`)).json()).toMatchObject({ status: 'CANCELLING' });
    await jobs.until(id, 'CANCELLED');
    expect(e.calls.at(-1)!.action).toBe('discard');
    expect([e.count('execute'), e.count('discard'), e.count('finalize'), e.staging.has(id)]).toEqual([2, 1, 0, false]);
    expect((await jobs.events(id)).map((m) => m.type)).toEqual(['motor.job.cancelado']);
    expect((await jobs.call('POST', `/v1/jobs/${id}/resume`)).statusCode).toBe(409);
    expect((await jobs.call('POST', `/v1/jobs/${id}/cancel`)).statusCode).toBe(202); // repetir o pedido nao e erro
  });

  it('cancelar um FAILED descarta a area temporaria e impede a retomada', async () => {
    const e = await executor({ chunks: 2 });
    e.state.reply = failing(2, 400);
    const id = await jobs.start(await jobs.define({ destinationId: e.destinationId }));
    await jobs.until(id, 'FAILED');
    expect(e.staging.has(id)).toBe(true);
    await jobs.call('POST', `/v1/jobs/${id}/cancel`);
    await jobs.until(id, 'CANCELLED');
    expect(e.staging.has(id)).toBe(false);
    expect((await jobs.call('POST', `/v1/jobs/${id}/retry-failed`)).statusCode).toBe(409);
  });

  it('janela fechada e runAfter seguram o inicio', async () => {
    const e = await executor({ chunks: 1 });
    const minute = (offset: number) => new Date(Date.now() + offset * 60_000).toISOString().slice(11, 16);
    const closed = await jobs.define({ destinationId: e.destinationId, window: { start: minute(120), end: minute(180), timeZone: 'UTC' } });
    const open = await jobs.define({ destinationId: e.destinationId, window: { start: minute(-60), end: minute(60), timeZone: 'UTC' } });
    const waiting = await jobs.start(closed);
    const later = await jobs.start(open, { runAfter: new Date(Date.now() + 1_500).toISOString() });
    await jobs.until(await jobs.start(open), 'COMPLETED');
    expect((await jobs.get(waiting)).status).toBe('PENDING');
    expect((await jobs.get(later)).status).toBe('PENDING');
    await jobs.until(later, 'COMPLETED');
    expect(e.calls.some((c) => c.body.jobId === waiting)).toBe(false);
  });

  it('janela que fecha no meio: conclui o lote em andamento e nao libera outro', async () => {
    const e = await executor({ chunks: 4 });
    e.state.reply = (c) => (c.action === 'execute' ? { status: 200, delayMs: 400 } : undefined);
    const minute = (offset: number) => new Date(Date.now() + offset * 60_000).toISOString().slice(11, 16);
    const name = await jobs.define({ destinationId: e.destinationId, maxConcurrency: 1, window: { start: minute(-60), end: minute(60), timeZone: 'UTC' } });
    const id = await jobs.start(name);
    await eventually(() => e.count('execute'), (n) => n === 1);
    // A definicao e imutavel; so o teste contorna a trava, para fechar a janela sem esperar uma hora.
    await engine.db.client.$transaction([
      engine.db.client.$executeRaw`ALTER TABLE job_definitions DISABLE TRIGGER job_definitions_immutable_tg`,
      engine.db.client.$executeRaw`UPDATE job_definitions SET window_start = ${minute(120)}, window_end = ${minute(180)} WHERE name = ${name}`,
      engine.db.client.$executeRaw`ALTER TABLE job_definitions ENABLE TRIGGER job_definitions_immutable_tg`,
    ]);
    await eventually(() => jobs.get(id), (j) => j.chunks.done === 1);
    await sleep(500);
    expect(await jobs.get(id)).toMatchObject({ status: 'RUNNING', chunks: { done: 1 } });
    expect(e.count('execute')).toBe(1);
  });

  describe('concurrencyKey', () => {
    it('QUEUE: um por vez, em ordem de criacao', async () => {
      const e = await executor({ chunks: 3 });
      e.state.reply = (c) => (c.action === 'execute' ? { status: 200, delayMs: 50 } : undefined);
      const name = await jobs.define({ destinationId: e.destinationId, maxConcurrency: 4, executorMaxConcurrency: 8 });
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push(await jobs.start(name, { concurrencyKey: 'fila/1' }));
      const other = await jobs.start(name, { concurrencyKey: 'fila/2' });
      for (const id of [...ids, other]) await jobs.until(id, 'COMPLETED');
      const sequence = e.calls.filter((c) => ids.includes(c.body.jobId)).map((c) => ids.indexOf(c.body.jobId));
      expect(sequence).toEqual([...sequence].sort());
    });

    it('job falho libera a chave so depois de o ultimo lote em andamento terminar', async () => {
      const e = await executor({ chunks: 2 });
      e.state.reply = (c) => (c.action !== 'execute' ? undefined : c.body.chunk === 1 ? { status: 400 } : { status: 200, delayMs: 500 });
      const name = await jobs.define({ destinationId: e.destinationId, maxConcurrency: 2, executorMaxConcurrency: 8 });
      const first = await jobs.start(name, { concurrencyKey: 'falha/1' });
      const second = await jobs.start(name, { concurrencyKey: 'falha/1' });
      await jobs.until(first, 'FAILED');
      await jobs.until(second, 'FAILED');
      const slow = e.calls.find((c) => c.body.jobId === first && c.body.chunk === 2)!;
      const next = e.calls.find((c) => c.body.jobId === second)!;
      expect(next.request.at - slow.request.at).toBeGreaterThanOrEqual(490);
    });

    it('REJECT recusa o segundo, mesmo com pedidos simultaneos', async () => {
      const e = await executor({ chunks: 1 });
      e.state.reply = () => ({ status: 200, delayMs: 300 });
      const name = await jobs.define({ destinationId: e.destinationId, concurrencyPolicy: 'REJECT' });
      const responses = await Promise.all(Array.from({ length: 8 }, () => jobs.call('POST', '/v1/jobs', { definition: name, concurrencyKey: 'rejeita/1' })));
      expect(responses.map((r) => r.statusCode).sort()).toEqual([202, ...Array(7).fill(409)]);
    });

    it('REPLACE cancela o anterior e roda o novo depois do descarte', async () => {
      const e = await executor({ chunks: 20 });
      e.state.reply = (c) => (c.action === 'execute' && e.count('discard') === 0 ? { status: 200, delayMs: 100 } : undefined);
      const name = await jobs.define({ destinationId: e.destinationId, concurrencyPolicy: 'REPLACE' });
      const old = await jobs.start(name, { concurrencyKey: 'troca/1' });
      await eventually(() => e.count('execute'), (n) => n >= 2);
      const fresh = await jobs.start(name, { concurrencyKey: 'troca/1' });
      await jobs.until(fresh, 'COMPLETED');
      expect((await jobs.get(old)).status).toBe('CANCELLED');
      expect(e.calls.findIndex((c) => c.body.jobId === fresh)).toBeGreaterThan(e.calls.findLastIndex((c) => c.body.jobId === old));
      expect(e.activated.has(old)).toBe(false);
    });
  });

  it('LOCAL recusado no cadastro sem handler registrado', async () => {
    await expect(jobs.define({ mode: 'LOCAL', handler: 'nao.existe' })).rejects.toMatchObject({ status: 400 });
    await expect(jobs.define({ mode: 'LOCAL', handler: 'constructor' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('executor fora do ar', () => {
  it('o circuito abre, o lote nao esgota tentativas e o job conclui quando ele volta', async () => {
    const engine = await startEngine({ JOB_CIRCUIT_FAILURE_THRESHOLD: '2', CIRCUIT_COOLDOWN_MS: '200', CIRCUIT_MAX_COOLDOWN_MS: '400' }, { jobs: { deliveryLimit: 2, retryMinMs: 100, retryMaxMs: 200 } });
    await engine.startRelay();
    await engine.startJobWorker();
    const jobs = jobsOf(engine);
    const e = await startExecutor(engine, { chunks: 4 });
    let down = false;
    e.state.reply = (c) => {
      if (c.action === 'execute' && c.body.chunk === 2) down = true;
      return down ? { status: 503 } : undefined;
    };
    const id = await jobs.start(await jobs.define({ destinationId: e.destinationId, maxConcurrency: 1 }));
    await eventually(() => jobs.chunks(id), (c) => c.some((x) => x.attempts >= 7), 30_000); // bem acima do delivery-limit
    expect((await jobs.get(id)).status).toBe('RUNNING');
    e.state.reply = () => undefined;
    await jobs.until(id, 'COMPLETED');
    expect(e.activated.get(id)).toEqual([0, 1, 2, 3]);
    await engine.close();
    await e.close();
  });
});

describe('modo ASYNC', () => {
  let engine: TestEngine;
  let jobs: ReturnType<typeof jobsOf>;
  let erp: { id: string; token: string };
  beforeAll(async () => {
    engine = await startEngine({}, { jobs: { deliveryLimit: 2, retryMinMs: 100, retryMaxMs: 300 } });
    await engine.startRelay();
    await engine.startJobWorker();
    jobs = jobsOf(engine);
    erp = await engine.api.login({ scopes: ['jobs:callback'] });
  });
  afterAll(() => engine.close());

  const setup = async (over: Parameters<typeof jobs.define>[0] = {}) => {
    const e = await startExecutor(engine);
    executors.push(e);
    return { e, name: await jobs.define({ mode: 'ASYNC', destinationId: e.destinationId, executorClientId: erp.id, heartbeatTimeoutMs: 700, ...over }) };
  };
  const callback = (id: string, action: string, attemptToken: string | undefined, extra: object = {}, token = erp.token) => jobs.call('POST', `/v1/jobs/${id}/chunks/1/${action}`, { attemptToken, ...extra }, token);

  it('rotina mais longa que o consumer_timeout conclui sem reentrega; a mensagem ja recebeu ack', async () => {
    const policies = await management<{ name: string; vhost: string; pattern: string; 'apply-to': string; priority: number; definition: object }[]>('GET', `/policies/${engine.broker.vhost}`);
    const policy = policies.find((p) => p.name === 'motor-jobs')!;
    await management('PUT', `/policies/${engine.broker.vhost}/motor-jobs`, { ...policy, definition: { ...policy.definition, 'consumer-timeout': 1_000 } });
    const { e, name } = await setup({ heartbeatTimeoutMs: 20_000 });
    const id = await jobs.start(name, { params: { lista: 7 } });
    const [start] = await eventually(() => e.calls, (c) => c.length === 1);
    expect(start).toMatchObject({ action: 'start', body: { jobId: id, chunk: 1, callbackPath: `/v1/jobs/${id}/chunks/1`, params: { lista: 7 } } });
    const attempt = start!.body.attemptToken;
    for (let i = 1; i <= 16; i++) {
      await sleep(200);
      expect((await callback(id, 'heartbeat', attempt, { progress: i * 5 })).json()).toEqual({ cancelRequested: false });
    }
    expect(await jobs.get(id)).toMatchObject({ status: 'RUNNING', percent: 80 });
    const queue = await eventually(
      () => management<{ messages?: number; messages_unacknowledged?: number }>('GET', `/queues/${engine.broker.vhost}/job.${name}`),
      (q) => q.messages !== undefined,
    );
    expect(queue).toMatchObject({ messages: 0, messages_unacknowledged: 0 });
    expect((await callback(id, 'complete', attempt, { result: { itens: 10 } })).statusCode).toBe(204);
    expect((await callback(id, 'complete', attempt)).statusCode).toBe(204); // resposta perdida
    expect(await jobs.until(id, 'COMPLETED')).toMatchObject({ result: { itens: 10 }, chunks: { done: 1, total: 1 } });
    expect(e.count('start')).toBe(1);
  });

  it('sem heartbeat: LOST, job falho e nenhuma reexecucao; o token antigo e recusado', async () => {
    const { e, name } = await setup();
    const id = await jobs.start(name);
    expect(await jobs.until(id, 'FAILED')).toMatchObject({ error: 'lote 1: sem heartbeat no prazo', chunks: { failed: 1 } });
    await sleep(1_000);
    expect(e.count('start')).toBe(1);
    const old = e.calls[0]!.body.attemptToken;
    for (const action of ['heartbeat', 'complete']) expect((await callback(id, action, old)).statusCode).toBe(409);
    // Repetir e decisao do operador, e a execucao nova tem outro token.
    await jobs.call('POST', `/v1/jobs/${id}/retry-failed`);
    await eventually(() => e.count('start'), (n) => n === 2);
    expect((await callback(id, 'complete', old)).statusCode).toBe(409);
    expect((await callback(id, 'complete', e.calls[1]!.body.attemptToken)).statusCode).toBe(204);
    await jobs.until(id, 'COMPLETED');
  });

  it('retryOnLost repete sozinho', async () => {
    const { e, name } = await setup({ retryOnLost: true });
    const id = await jobs.start(name);
    await eventually(() => e.count('start'), (n) => n === 2);
    expect((await callback(id, 'complete', e.calls[1]!.body.attemptToken)).statusCode).toBe(204);
    await jobs.until(id, 'COMPLETED');
  });

  it('disparo sem resposta nao e repetido: a rotina pode ter comecado', async () => {
    const { e, name } = await setup({ chunkTimeoutMs: 200, heartbeatTimeoutMs: 1_500 });
    e.state.reply = () => ({ status: 202, delayMs: 800 });
    const id = await jobs.start(name);
    await eventually(() => jobs.chunks(id), (c) => /aguardando heartbeat/.test(c[0]?.error ?? ''));
    await sleep(500);
    expect(e.count('start')).toBe(1);
    expect((await callback(id, 'complete', e.calls[0]!.body.attemptToken)).statusCode).toBe(204);
    await jobs.until(id, 'COMPLETED');
  });

  it('recusa do executor antes de comecar e repetida; falha informada encerra', async () => {
    const { e, name } = await setup({ heartbeatTimeoutMs: 20_000 });
    let first = true;
    e.state.reply = () => {
      if (!first) return undefined;
      first = false;
      return { status: 500 };
    };
    const id = await jobs.start(name);
    await eventually(() => e.count('start'), (n) => n === 2);
    expect((await callback(id, 'fail', e.calls[1]!.body.attemptToken, { error: 'lista bloqueada, token=abc123' })).statusCode).toBe(204);
    expect((await jobs.until(id, 'FAILED')).error).toBe('lote 1: lista bloqueada, token="***"');
  });

  it('cancelamento e avisado no heartbeat e conclui quando a rotina para', async () => {
    const { e, name } = await setup({ heartbeatTimeoutMs: 20_000 });
    const id = await jobs.start(name);
    await eventually(() => e.count('start'), (n) => n === 1);
    const attempt = e.calls[0]!.body.attemptToken;
    await eventually(() => jobs.chunks(id), (c) => c[0]!.heartbeatAt !== null);
    expect((await jobs.call('POST', `/v1/jobs/${id}/pause`)).statusCode).toBe(409);
    await jobs.call('POST', `/v1/jobs/${id}/cancel`);
    expect((await callback(id, 'heartbeat', attempt)).json()).toEqual({ cancelRequested: true });
    await callback(id, 'fail', attempt, { error: 'interrompida' });
    await jobs.until(id, 'CANCELLED');
  });

  it('so o cliente executor chama os callbacks, nem admin pode', async () => {
    const { e, name } = await setup({ heartbeatTimeoutMs: 20_000 });
    const id = await jobs.start(name);
    await eventually(() => e.count('start'), (n) => n === 1);
    const attempt = e.calls[0]!.body.attemptToken;
    const other = await engine.api.login({ scopes: ['jobs:callback'] });
    const admin = await engine.api.login({ scopes: ['admin'] });
    for (const t of [other.token, admin.token, engine.token]) expect((await callback(id, 'complete', attempt, {}, t)).statusCode).toBe(403);
    expect((await callback(id, 'complete', attempt)).statusCode).toBe(204);
  });
});
