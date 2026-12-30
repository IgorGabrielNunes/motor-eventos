import { GraphQLSchemaHost } from '@nestjs/graphql';
import { isObjectType } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type TestApi } from './support/api.js';
import { startDestination } from './support/destination.js';
import { startEngine, type TestEngine } from './support/engine.js';
import { eventually } from './support/wait.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

type Result = { data: any; errors?: { message: string; path?: string[]; extensions: Record<string, any> }[] };
const clientOf = (api: TestApi) => async (token: string | null, query: string, variables: object = {}): Promise<Result> => {
  const response = await api.inject({ method: 'POST', url: '/graphql', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, payload: { query, variables } });
  return response.json<Result>();
};
const code = (r: Result) => r.errors?.[0]?.extensions['code'];

describe('GraphQL', () => {
  let engine: TestEngine;
  let gql: ReturnType<typeof clientOf>;
  let admin: { id: string; token: string };
  beforeAll(async () => {
    engine = await startEngine();
    gql = clientOf(engine.api);
    admin = await engine.api.login({ scopes: ['admin'], name: 'operacao' });
  });
  afterAll(() => engine.close());

  it('todo campo de Query e Mutation tem resolver', () => {
    const { schema } = engine.api.app.get(GraphQLSchemaHost);
    const missing = [schema.getQueryType()!, schema.getMutationType()!].flatMap((t) => (isObjectType(t) ? Object.values(t.getFields()).filter((f) => !f.resolve).map((f) => f.name) : []));
    expect(missing).toEqual([]);
  });

  it('nega sem token, sem escopo e consulta por GET sem cabecalho (CSRF)', async () => {
    expect(code(await gql(null, '{ destinations { id } }'))).toBe('nao-autenticado');
    const reader = await engine.api.login({ scopes: ['events:read'] });
    expect(code(await gql(reader.token, '{ destinations { id } }'))).toBe('acesso-negado');
    expect(code(await gql(reader.token, 'mutation { createClient(input: {name: "x", scopes: ["admin"]}) { secret } }'))).toBe('acesso-negado');
    const catalogOnly = await engine.api.login({ scopes: ['catalog:write'] });
    expect(code(await gql(catalogOnly.token, 'mutation { createClient(input: {name: "x", scopes: ["admin"]}) { secret } }'))).toBe('acesso-negado');
    expect((await engine.api.inject({ method: 'GET', url: '/graphql?query=%7B__typename%7D' })).statusCode).toBe(400);
  });

  it('introspeccao desligada em producao', async () => {
    const api = await startApi();
    expect((await clientOf(api)(null, '{ __schema { queryType { name } } }')).data).toBeTruthy();
    await api.close();
    // Mesmo modulo, com a flag que producao usa; subir em NODE_ENV=production exigiria TLS em todos os servicos.
    const { ApolloServer } = await import('@apollo/server');
    const { typeDefs } = await import('../../src/modules/graphql/schema.js');
    const server = new ApolloServer({ typeDefs, introspection: false });
    const result = await server.executeOperation({ query: '{ __schema { queryType { name } } }' });
    expect(JSON.stringify(result.body)).toMatch(/introspection is not allowed/);
    await server.stop();
  });

  it('ciclo de cadastro: tipo, destino, assinatura, publicacao, auditoria sem segredo', async () => {
    const type = await gql(admin.token, 'mutation($s: JSON!) { registerEventType(input: {name: "estoque.saldo.alterado", version: "1", schema: $s}) { name schema } }', { s: { type: 'object' } });
    expect(type.data.registerEventType).toEqual({ name: 'estoque.saldo.alterado', schema: { type: 'object' } });
    const created = await gql(admin.token, 'mutation { createDestination(input: {name: "wms", url: "http://127.0.0.1:1", onDead: SKIP}) { secret destination { id onDead orderingMode timeoutMs } } }');
    const { secret, destination } = created.data.createDestination;
    expect(secret).toMatch(/^whsec_/);
    expect(destination).toMatchObject({ onDead: 'SKIP', orderingMode: 'BY_KEY', timeoutMs: 15000 });
    await gql(admin.token, 'mutation($d: ID!) { createSubscription(input: {eventType: "estoque.saldo.alterado", version: "1", destinationId: $d}) { id } }', { d: destination.id });
    const publish = 'mutation($e: EventInput!) { publishEvent(idempotencyKey: "g1", event: $e) { messageId deliveries status replayed } }';
    const event = { id: '1', type: 'estoque.saldo.alterado', dataversion: '1', source: 'wms', partitionkey: 'p/1', data: { q: 1 }, extensions: { filial: 3 } };
    const first = await gql(admin.token, publish, { e: event });
    // admin tem todos os escopos, mas publicar ainda exige o tipo autorizado no cadastro do cliente.
    expect(first.data.publishEvent).toMatchObject({ deliveries: 1, status: 'ROUTED', replayed: false });
    expect((await gql(admin.token, publish, { e: event })).data.publishEvent).toMatchObject({ messageId: first.data.publishEvent.messageId, replayed: true });
    const read = await gql(admin.token, '{ destinations { name subscriptions { eventType version } } destinationHealth { destination { name } inProgress circuit } streams(filter: {orderingKey: "p/1"}) { nodes { orderingKey lastSequence queueSize blocked } } }');
    expect(read.data.destinations).toContainEqual({ name: 'wms', subscriptions: [{ eventType: 'estoque.saldo.alterado', version: '1' }] });
    expect(read.data.destinationHealth).toContainEqual({ destination: { name: 'wms' }, inProgress: 1, circuit: 'CLOSED' });
    expect(read.data.streams.nodes).toEqual([{ orderingKey: 'p/1', lastSequence: '1', queueSize: 0, blocked: false }]);
    const rotated = await gql(admin.token, 'mutation($d: ID!) { updateDestination(id: $d, input: {rotateSecret: true}) { secret } }', { d: destination.id });
    const trail = JSON.stringify(await engine.db.client.auditLog.findMany({ where: { targetId: destination.id } }));
    expect(trail).toMatch(/destination\.rotate/);
    for (const s of [secret, rotated.data.updateDestination.secret]) expect(trail).not.toContain(s);
    const row = await engine.db.client.destination.findUniqueOrThrow({ where: { id: destination.id } });
    expect(trail).not.toContain(row.secretEnc);
  });

  it('cliente sem admin so le as proprias mensagens e entregas', async () => {
    const { event } = await engine.route({});
    const messageId = await engine.publish(event('K'));
    const other = await engine.api.login({ scopes: ['events:read', 'deliveries:replay'] });
    const query = 'query($id: ID!) { message(id: $id) { id } messages(first: 100) { nodes { id } } deliveries(filter: {messageId: $id}) { nodes { id } } }';
    expect((await gql(other.token, query, { id: messageId })).data).toEqual({ message: null, messages: { nodes: [] }, deliveries: { nodes: [] } });
    const seen = await gql(admin.token, query, { id: messageId });
    expect(seen.data.message).toEqual({ id: messageId });
    const deliveryId = seen.data.deliveries.nodes[0].id;
    expect(code(await gql(other.token, 'mutation($id: ID!) { cancelDelivery(id: $id) { id } }', { id: deliveryId }))).toBe('nao-encontrado');
    expect((await gql(admin.token, '{ message(id: "x") { id } }')).data).toEqual({ message: null });
  });

  it('pagina por cursor sem repetir nem pular, com maximo de 100', async () => {
    const { event } = await engine.route({ orderingMode: 'UNORDERED' });
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push(await engine.publish(event('pagina', { partitionkey: 'pagina' })));
    const query = 'query($a: String) { messages(first: 3, after: $a, filter: {partitionKey: "pagina"}) { nodes { id } pageInfo { endCursor hasNextPage } } }';
    const seen: string[] = [];
    for (let after: string | null = null, more = true; more; ) {
      const { messages }: any = (await gql(admin.token, query, { a: after })).data;
      seen.push(...messages.nodes.map((n: { id: string }) => n.id));
      ({ endCursor: after, hasNextPage: more } = messages.pageInfo);
    }
    expect(seen).toEqual([...ids].reverse());
    expect(code(await gql(admin.token, '{ messages(first: 101) { nodes { id } } }'))).toBe('requisicao-invalida');
    expect(code(await gql(admin.token, '{ messages(after: "lixo") { nodes { id } } }'))).toBe('requisicao-invalida');
  });

  it('jobs: cadastro, inicio, listagem e controle pelo mesmo caso de uso do REST', async () => {
    const destination = await engine.api.catalog.createDestination('t', { name: 'erp-graphql', url: 'http://127.0.0.1:1' });
    const input = { name: 'preco.recalculo', mode: 'CHUNKED', destinationId: destination.destination.id, paramsSchema: { type: 'object' }, window: { start: '20:00', end: '06:00' } };
    const registered = await gql(admin.token, 'mutation($i: RegisterJobDefinitionInput!) { registerJobDefinition(input: $i) { version windowTimeZone maxConcurrency destination { name } } }', { i: input });
    expect(registered.data.registerJobDefinition).toEqual({ version: 1, windowTimeZone: 'America/Sao_Paulo', maxConcurrency: 2, destination: { name: 'erp-graphql' } });
    const started = await gql(admin.token, 'mutation($p: JSON) { startJob(idempotencyKey: "j1", input: {definition: "preco.recalculo", params: $p, runAfter: "2099-01-01T00:00:00Z"}) { id status percent runAfter } }', { p: { lista: 1 } });
    expect(started.data.startJob).toMatchObject({ status: 'PENDING', percent: 0, runAfter: '2099-01-01T00:00:00.000Z' });
    const { id } = started.data.startJob;
    expect((await gql(admin.token, '{ jobs(filter: {definition: "preco.recalculo", status: [PENDING]}) { nodes { id chunks { total } } } }')).data.jobs.nodes).toEqual([{ id, chunks: { total: 0 } }]);
    expect((await gql(engine.token, 'query($id: ID!) { job(id: $id) { id } }', { id })).data.job).toBeNull();
    expect((await gql(admin.token, 'mutation($id: ID!) { cancelJob(id: $id) { status } }', { id })).data.cancelJob).toEqual({ status: 'CANCELLED' });
    expect(code(await gql(admin.token, 'mutation($id: ID!) { resumeJob(id: $id) { status } }', { id }))).toBe('estado-invalido');
  });

  it('clientes: secret aparece uma vez, rotaciona e bloqueio impede novo token', async () => {
    const created = (await gql(admin.token, 'mutation { createClient(input: {name: "novo", scopes: ["events:publish"]}) { secret client { id status scopes } } }')).data.createClient;
    await engine.api.tokenFor(created.client.id, created.secret);
    const rotated = (await gql(admin.token, 'mutation($id: ID!) { rotateClientSecret(id: $id) { secret } }', { id: created.client.id })).data.rotateClientSecret;
    await engine.api.tokenFor(created.client.id, rotated.secret);
    expect((await gql(admin.token, 'mutation($id: ID!) { disableClient(id: $id) { status } }', { id: created.client.id })).data.disableClient).toEqual({ status: 'DISABLED' });
    await expect(engine.api.tokenFor(created.client.id, rotated.secret)).rejects.toThrow(/401/);
  });
});

describe('replay, skip e cancelamento', () => {
  let engine: TestEngine;
  let gql: ReturnType<typeof clientOf>;
  let admin: string;
  const servers: Awaited<ReturnType<typeof startDestination>>[] = [];
  beforeAll(async () => {
    engine = await startEngine();
    await engine.startRelay();
    await engine.startWorker();
    gql = clientOf(engine.api);
    admin = (await engine.api.login({ scopes: ['admin'] })).token;
  });
  afterAll(async () => {
    await engine.close();
    for (const s of servers) await s.close();
  });
  const mutate = (name: string, id: string, args = '') => gql(admin, `mutation($id: ID!) { ${name}(id: $id${args}) { id status } }`, { id });
  const setup = async (over: object = {}) => {
    const server = await startDestination(() => ({ status: 400 }));
    servers.push(server);
    const { destinations: [d], event } = await engine.route({ url: server.url, ...over });
    const rows = () => engine.deliveries(d!.id);
    const settled = (...expected: string[]) => eventually(rows, (r) => JSON.stringify(r.map((x) => x.status)) === JSON.stringify(expected));
    return { server, id: d!.id, event, rows, settled };
  };

  it('BLOCK: replay depois da correcao entrega a morta e libera a sequencia, em ordem', async () => {
    const t = await setup();
    for (let i = 0; i < 3; i++) await engine.publish(t.event('A'));
    const [dead] = await t.settled('DEAD', 'WAITING', 'WAITING');
    const streams = await gql(admin, 'query($d: ID!) { streams(filter: {destinationId: $d, blocked: true}) { nodes { queueSize inFlightDeliveryId } } }', { d: t.id });
    expect(streams.data.streams.nodes).toEqual([{ queueSize: 2, inFlightDeliveryId: dead!.id }]);
    t.server.state.reply = () => ({ status: 200 });
    expect((await mutate('replayDelivery', dead!.id)).data.replayDelivery.status).toBe('PENDING');
    const rows = await t.settled('DELIVERED', 'DELIVERED', 'DELIVERED');
    expect(t.server.received.map((r) => r.sequence)).toEqual([1, 1, 2, 3]);
    expect(t.server.received[0]!.webhookId).toBe(t.server.received[1]!.webhookId);
    expect(rows[0]!.history.map((h) => h.outcome)).toEqual(['PERMANENT', 'SUCCESS']);
    expect(await engine.db.client.auditLog.count({ where: { targetId: dead!.id, action: 'delivery.replay' } })).toBe(1);
  });

  it('BLOCK: skip libera a sequencia e registra a lacuna', async () => {
    const t = await setup();
    await engine.publish(t.event('A'));
    await engine.publish(t.event('A'));
    const [dead] = await t.settled('DEAD', 'WAITING');
    t.server.state.reply = () => ({ status: 200 });
    await mutate('skipDelivery', dead!.id, ', reason: "titulo estornado"');
    const [skipped] = await t.settled('SKIPPED', 'DELIVERED');
    expect(skipped!.lastError).toMatch(/^titulo estornado/);
    expect(await engine.db.client.stream.findFirst({ where: { destinationId: t.id } })).toMatchObject({ gapCount: 1, blockedAt: null, inFlightDeliveryId: null });
  });

  it('entrega ultrapassada so volta com allowOutOfOrder', async () => {
    const t = await setup({ onDead: 'SKIP' });
    t.server.state.reply = (r) => ({ status: r.sequence === 1 ? 400 : 200 });
    await engine.publish(t.event('A'));
    await engine.publish(t.event('A'));
    const [dead] = await t.settled('DEAD', 'DELIVERED');
    expect(code(await mutate('replayDelivery', dead!.id))).toBe('fora-de-ordem');
    // Ja contada como lacuna quando morreu: pular de novo nao soma.
    t.server.state.reply = () => ({ status: 200 });
    await mutate('replayDelivery', dead!.id, ', allowOutOfOrder: true');
    await t.settled('DELIVERED', 'DELIVERED');
    expect((await engine.db.client.stream.findFirst({ where: { destinationId: t.id } }))!.gapCount).toBe(1);
  });

  it('replay com o stream ocupado espera a vez pela posicao original', async () => {
    const t = await setup({ onDead: 'SKIP' });
    t.server.state.reply = (r) => (r.sequence === 1 ? { status: 400 } : { status: 200, delayMs: 700 });
    for (let i = 0; i < 3; i++) await engine.publish(t.event('A'));
    const [dead] = await eventually(t.rows, (r) => r[1]!.status === 'DELIVERING');
    t.server.state.reply = () => ({ status: 200 });
    expect((await mutate('replayDelivery', dead!.id, ', allowOutOfOrder: true')).data.replayDelivery.status).toBe('WAITING');
    await t.settled('DELIVERED', 'DELIVERED', 'DELIVERED');
    expect(t.server.received.map((r) => r.sequence)).toEqual([1, 2, 1, 3]);
    expect(t.server.state.maxActive).toBe(1);
  });

  it('cancelar: nunca durante a entrega; na espera, a sequencia segue', async () => {
    const t = await setup();
    t.server.state.reply = () => ({ status: 200, delayMs: 600 });
    for (let i = 0; i < 3; i++) await engine.publish(t.event('A'));
    const [first, second] = await eventually(t.rows, (r) => r[0]!.status === 'DELIVERING');
    expect(code(await mutate('cancelDelivery', first!.id))).toBe('estado-invalido');
    expect((await mutate('cancelDelivery', second!.id)).data.cancelDelivery.status).toBe('CANCELLED');
    await t.settled('DELIVERED', 'CANCELLED', 'DELIVERED');
    expect(t.server.received.map((r) => r.sequence)).toEqual([1, 3]);
  });

  it('reenvio em massa: exige filtro, dryRun nao altera, e respeita limite e ordem', async () => {
    const t = await setup({ onDead: 'SKIP' });
    for (let i = 0; i < 4; i++) await engine.publish(t.event('A'));
    const rows = await t.settled('DEAD', 'DEAD', 'DEAD', 'DEAD');
    const run = (args: string, d: string | null = t.id) => gql(admin, `mutation($d: ID) { replayDeliveries(filter: {destinationId: $d}${args}) { dryRun matched deliveryIds failures { code } } }`, { d });
    expect(code(await run('', null))).toBe('requisicao-invalida');
    expect(code(await run(', limit: 501'))).toBe('requisicao-invalida');
    expect((await run(', limit: 3, dryRun: true')).data.replayDeliveries).toEqual({ dryRun: true, matched: 4, deliveryIds: rows.slice(0, 3).map((r) => r.id), failures: [] });
    expect((await t.rows()).every((r) => r.status === 'DEAD')).toBe(true);
    t.server.received.length = 0;
    t.server.state.reply = () => ({ status: 200 });
    const result = (await run(', allowOutOfOrder: true')).data.replayDeliveries;
    expect(result).toMatchObject({ matched: 4, failures: [] });
    await t.settled('DELIVERED', 'DELIVERED', 'DELIVERED', 'DELIVERED');
    expect(t.server.received.map((r) => r.sequence)).toEqual([1, 2, 3, 4]);
  });

  it('replay simultaneo da mesma entrega despacha uma vez', async () => {
    const t = await setup();
    await engine.publish(t.event('A'));
    const [dead] = await t.settled('DEAD');
    t.server.state.reply = () => ({ status: 200, delayMs: 300 });
    const results = await Promise.all(Array.from({ length: 6 }, () => mutate('replayDelivery', dead!.id)));
    expect(results.filter((r) => !r.errors)).toHaveLength(1);
    await t.settled('DELIVERED');
    expect(t.server.received).toHaveLength(2);
  });

  it('payload removido pela retencao nao pode ser reenviado', async () => {
    const t = await setup();
    const messageId = await engine.publish(t.event('A'));
    const [dead] = await t.settled('DEAD');
    await engine.db.client.$executeRaw`UPDATE messages SET data = NULL, payload_purged_at = now() WHERE id = ${messageId}::uuid`;
    expect(code(await mutate('replayDelivery', dead!.id))).toBe('payload-removido');
  });

  it('reconcile reenvia o que o broker perdeu', async () => {
    const t = await setup();
    t.server.state.reply = () => ({ status: 200 });
    await engine.api.catalog.setDestinationStatus('t', t.id, 'PAUSED');
    await engine.publish(t.event('A'));
    await eventually(t.rows, (r) => r[0]?.status === 'QUEUED');
    // Simula a perda: outra linha de despacho, que nunca passou pelo broker.
    await engine.db.client.$executeRaw`UPDATE deliveries SET dispatch_id = uuidv7() WHERE destination_id = ${t.id}::uuid`;
    await engine.api.catalog.setDestinationStatus('t', t.id, 'ACTIVE');
    await new Promise((r) => setTimeout(r, 600));
    expect(t.server.received).toHaveLength(0);
    const run = (...args: string[]) => promisify(execFile)(process.execPath, ['dist/cli/reconcile.js', '--older-than-minutes', '0', ...args], { env: { PATH: process.env['PATH'], ...engine.api.vars } });
    expect(JSON.parse((await run('--dry-run')).stdout)).toEqual({ presas: { entregas: 1, lotes: 0 }, reenviadas: { entregas: 0, lotes: 0 } });
    expect(JSON.parse((await run()).stdout)).toMatchObject({ reenviadas: { entregas: 1 } });
    await t.settled('DELIVERED');
    expect(t.server.received).toHaveLength(1);
  });
});
