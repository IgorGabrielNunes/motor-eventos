import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type TestApi } from './support/api.js';
import { buildEvent, TITULO, TITULO_SCHEMA } from './support/events.js';

describe('ingestao', () => {
  let api: TestApi;
  let producer: Awaited<ReturnType<TestApi['login']>>;
  beforeAll(async () => {
    api = await startApi();
    await api.catalog.registerEventType('teste', { name: TITULO, version: '1', schema: TITULO_SCHEMA });
    producer = await api.login({ eventTypes: ['financeiro.*'], sources: ['erp'] });
  });
  afterAll(() => api.close());

  const publish = (event: unknown, key?: string, token = producer.token) =>
    api.inject({ method: 'POST', url: '/v1/events', headers: { authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) }, payload: event as object });

  it('aceita, persiste e responde 202', async () => {
    const event = buildEvent({ filial: 7 });
    const response = await publish(event, 'k-1');
    expect(response.statusCode).toBe(202);
    const body = response.json();
    expect(body).toMatchObject({ eventId: event.id, status: 'UNROUTED', deliveries: 0 });
    const row = await api.db.client.message.findUniqueOrThrow({ where: { id: body.messageId } });
    const { data, ...envelope } = event;
    expect(row).toMatchObject({ data, envelope, clientId: producer.id });
  });

  it('repeticao devolve a resposta original; conteudo diferente da 409', async () => {
    const event = buildEvent();
    const first = await publish(event, 'k-2');
    const again = await publish(event, 'k-2');
    expect(again.statusCode).toBe(202);
    expect(again.body).toBe(first.body);
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect((await publish({ ...event, data: { tituloId: 2 } }, 'k-2')).statusCode).toBe(409);
  });

  it('a mesma chave em clientes diferentes nao colide', async () => {
    const other = await api.login({ eventTypes: ['*'], sources: ['*'] });
    const first = (await publish(buildEvent(), 'k-3')).json();
    const second = (await publish(buildEvent(), 'k-3', other.token)).json();
    expect(second.messageId).not.toBe(first.messageId);
  });

  it('50 requisicoes simultaneas com a mesma chave geram uma mensagem', async () => {
    const event = buildEvent();
    const responses = await Promise.all(Array.from({ length: 50 }, () => publish(event, 'k-corrida')));
    expect(new Set(responses.map((r) => r.statusCode))).toEqual(new Set([202]));
    expect(new Set(responses.map((r) => r.body)).size).toBe(1);
    expect(responses.filter((r) => !r.headers['idempotency-replayed'])).toHaveLength(1);
    expect(await api.db.client.message.count({ where: { idempotencyKey: 'k-corrida' } })).toBe(1);
  });

  it.each<[string, Record<string, unknown>, number]>([
    ['contrato violado', { data: { tituloId: 'x' } }, 422],
    ['tipo sem cadastro', { type: 'financeiro.outro' }, 422],
    ['versao sem cadastro', { dataversion: '9' }, 422],
    ['tipo nao autorizado', { type: 'rh.admissao' }, 403],
    ['source de outro sistema', { source: 'crm' }, 403],
    ['envelope invalido', { specversion: '0.3' }, 400],
    ['NUL no payload', { data: { tituloId: 1, obs: 'a\u0000b' } }, 422],
    ['acima de 256 KB', { data: { tituloId: 1, obs: 'x'.repeat(256 * 1024) } }, 413],
    ['muito acima do limite', { data: { tituloId: 1, obs: 'x'.repeat(600 * 1024) } }, 413],
  ])('recusa %s', async (_, over, status) => {
    const response = await publish(buildEvent(over), `k-${Math.random()}`);
    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ status, type: expect.stringMatching(/^urn:motor:erro:/) });
  });

  it('exige Idempotency-Key e escopo', async () => {
    expect((await publish(buildEvent())).statusCode).toBe(400);
    const reader = await api.login({ scopes: ['events:read'] });
    expect((await publish(buildEvent(), 'k-x', reader.token)).statusCode).toBe(403);
  });

  it('JSON malformado responde 400 sem vazar detalhe interno', async () => {
    const response = await api.inject({ method: 'POST', url: '/v1/events', headers: { authorization: `Bearer ${producer.token}`, 'idempotency-key': 'k', 'content-type': 'application/json' }, payload: '{"a":' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ type: 'urn:motor:erro:requisicao-invalida', title: 'Requisicao invalida', status: 400 });
  });

  it('aceita application/cloudevents+json', async () => {
    const response = await api.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${producer.token}`, 'idempotency-key': 'k-ce', 'content-type': 'application/cloudevents+json' },
      payload: JSON.stringify(buildEvent()),
    });
    expect(response.statusCode).toBe(202);
  });

  describe('lote', () => {
    const batch = (payload: unknown) => api.inject({ method: 'POST', url: '/v1/events/batch', headers: { authorization: `Bearer ${producer.token}` }, payload: payload as object });
    const item = (idempotencyKey: string, over = {}) => ({ idempotencyKey, event: buildEvent(over) });

    it('falha de um item recusa os seguintes da mesma chave e so eles', async () => {
      const response = await batch([
        item('b-1', { partitionkey: 'A' }),
        item('b-2', { partitionkey: 'A', data: {} }),
        item('b-3', { partitionkey: 'B' }),
        item('b-4', { partitionkey: 'A' }),
        item('b-5', { partitionkey: 'B' }),
      ]);
      expect(response.statusCode).toBe(207);
      expect(response.json().results.map((r: { statusCode: number }) => r.statusCode)).toEqual([202, 422, 202, 424, 202]);
      expect(await api.db.client.message.count({ where: { idempotencyKey: { startsWith: 'b-' } } })).toBe(3);
    });

    it('aceita lote maior que o limite de um evento e recusa mais de 100 itens', async () => {
      const big = 'x'.repeat(100 * 1024);
      const ok = await batch(Array.from({ length: 5 }, (_, i) => item(`g-${i}`, { data: { tituloId: 1, obs: big } })));
      expect(ok.json().results.every((r: { statusCode: number }) => r.statusCode === 202)).toBe(true);
      expect((await batch(Array.from({ length: 101 }, (_, i) => item(`h-${i}`)))).statusCode).toBe(400);
      expect((await batch([])).statusCode).toBe(400);
    });
  });

  it('publica o OpenAPI com o contrato do envelope', async () => {
    const document = (await api.inject({ method: 'GET', url: '/v1/openapi.json' })).json();
    expect(document.openapi).toBe('3.1.0');
    expect(document.components.schemas.CloudEvent.required).toContain('dataversion');
  });
});
