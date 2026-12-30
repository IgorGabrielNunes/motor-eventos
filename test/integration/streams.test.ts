import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeliveryStore } from '../../src/modules/delivery/infra/delivery-store.js';
import type { AttemptOutcome } from '../../src/modules/delivery/domain/delivery.js';
import { startApi, type TestApi } from './support/api.js';
import { buildEvent, TITULO, TITULO_SCHEMA } from './support/events.js';

describe('streams ordenados', () => {
  let api: TestApi;
  let store: DeliveryStore;
  let publish: (event: object) => Promise<{ statusCode: number; json: () => { messageId: string } }>;
  let versions = 0;

  beforeAll(async () => {
    api = await startApi();
    store = new DeliveryStore(api.db);
    const { token } = await api.login({});
    let key = 0;
    publish = (event) => api.inject({ method: 'POST', url: '/v1/events', headers: { authorization: `Bearer ${token}`, 'idempotency-key': `s-${++key}` }, payload: event });
  });
  afterAll(() => api.close());

  /** Tipo proprio por teste, com um ou mais destinos assinantes. */
  async function route(...destinations: { orderingMode?: 'BY_KEY' | 'STRICT' | 'UNORDERED'; onDead?: 'BLOCK' | 'SKIP' }[]) {
    const version = String(++versions);
    await api.catalog.registerEventType('t', { name: TITULO, version, schema: TITULO_SCHEMA });
    const ids: string[] = [];
    for (const [i, options] of destinations.entries()) {
      const { destination } = await api.catalog.createDestination('t', { name: `d-${version}-${i}`, url: 'http://localhost/x', ...options });
      await api.catalog.createSubscription('t', { eventType: TITULO, version, destinationId: destination.id });
      ids.push(destination.id);
    }
    return { ids, event: (partitionkey: string | undefined, over = {}) => buildEvent({ dataversion: version, partitionkey, subject: undefined, ...over }) };
  }

  const deliveriesOf = (destinationId: string) => api.db.client.delivery.findMany({ where: { destinationId }, orderBy: [{ streamId: 'asc' }, { seq: 'asc' }], include: { outbox: true } });
  const streamOf = (destinationId: string, orderingKey: string) => api.db.client.stream.findUniqueOrThrow({ where: { destinationId_orderingKey: { destinationId, orderingKey } } });

  async function attempt(deliveryId: string, outcome: AttemptOutcome) {
    const { dispatchId } = await api.db.client.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    const claim = await store.claim(deliveryId, dispatchId!, 10_000);
    if (claim.kind !== 'claimed') throw new Error(claim.kind);
    return store.finish(claim.delivery, { outcome, startedAt: new Date(), durationMs: 1 });
  }

  it('so a primeira do stream vai ao outbox; outra chave nao espera', async () => {
    const { ids, event } = await route({});
    for (const key of ['A', 'A', 'B', 'A']) expect((await publish(event(key))).statusCode).toBe(202);
    const a = await streamOf(ids[0]!, 'A');
    const rows = await deliveriesOf(ids[0]!);
    const ofA = rows.filter((r) => r.streamId === a.id);
    expect(ofA.map((r) => [Number(r.seq), r.status, r.outbox.length])).toEqual([[1, 'PENDING', 1], [2, 'WAITING', 0], [3, 'WAITING', 0]]);
    expect(a.inFlightDeliveryId).toBe(ofA[0]!.id);
    expect(rows.find((r) => r.streamId !== a.id)).toMatchObject({ seq: 1n, status: 'PENDING' });
  });

  it('subject substitui partitionkey; sem nenhum dos dois, BY_KEY responde 422 e nada persiste', async () => {
    const { ids, event } = await route({});
    expect((await publish(event(undefined, { subject: 'titulo/9' }))).statusCode).toBe(202);
    await expect(streamOf(ids[0]!, 'titulo/9')).resolves.toBeTruthy();
    const before = await api.db.client.message.count();
    expect((await publish(event(undefined))).statusCode).toBe(422);
    expect(await api.db.client.message.count()).toBe(before);
  });

  it('fan-out cria uma entrega por destino, cada um no seu modo', async () => {
    const { ids, event } = await route({}, { orderingMode: 'STRICT' }, { orderingMode: 'UNORDERED' });
    for (const key of ['A', 'B']) await publish(event(key));
    expect((await deliveriesOf(ids[0]!)).map((d) => d.status)).toEqual(['PENDING', 'PENDING']);
    expect((await deliveriesOf(ids[1]!)).map((d) => d.status)).toEqual(['PENDING', 'WAITING']);
    expect((await streamOf(ids[1]!, '*')).lastSeq).toBe(2n);
    expect((await deliveriesOf(ids[2]!)).map((d) => [d.status, d.streamId])).toEqual([['PENDING', null], ['PENDING', null]]);
  });

  it('retry segura o stream; conclusao promove a proxima com outbox', async () => {
    const { ids, event } = await route({});
    for (let i = 0; i < 2; i++) await publish(event('A'));
    const [first, second] = await deliveriesOf(ids[0]!);
    await attempt(first!.id, 'TEMPORARY');
    expect((await deliveriesOf(ids[0]!)).map((d) => d.status)).toEqual(['RETRYING', 'WAITING']);
    await attempt(first!.id, 'SUCCESS');
    const after = await deliveriesOf(ids[0]!);
    expect(after.map((d) => [d.status, d.outbox.length])).toEqual([['DELIVERED', 1], ['PENDING', 1]]);
    await attempt(second!.id, 'SUCCESS');
    expect(await streamOf(ids[0]!, 'A')).toMatchObject({ inFlightDeliveryId: null, blockedAt: null });
  });

  it('DEAD bloqueia so o proprio stream em BLOCK e segue com lacuna em SKIP', async () => {
    const { ids, event } = await route({ onDead: 'BLOCK' }, { onDead: 'SKIP' });
    for (const key of ['A', 'A', 'B']) await publish(event(key));
    for (const id of ids) {
      const { inFlightDeliveryId } = await streamOf(id, 'A');
      await attempt(inFlightDeliveryId!, 'PERMANENT');
    }
    const blocked = await streamOf(ids[0]!, 'A');
    expect(blocked.blockedAt).not.toBeNull();
    expect((await deliveriesOf(ids[0]!)).filter((d) => d.streamId === blocked.id).map((d) => d.status)).toEqual(['DEAD', 'WAITING']);
    expect(await streamOf(ids[0]!, 'B')).toMatchObject({ blockedAt: null });
    const skipped = await streamOf(ids[1]!, 'A');
    expect(skipped).toMatchObject({ blockedAt: null, gapCount: 1 });
    expect((await deliveriesOf(ids[1]!)).filter((d) => d.streamId === skipped.id).map((d) => d.status)).toEqual(['DEAD', 'PENDING']);
  });

  it('claim: despacho antigo e descartado, lease valido e respeitado e lease vencido e retomado', async () => {
    const { ids, event } = await route({});
    await publish(event('A'));
    const [delivery] = await deliveriesOf(ids[0]!);
    const claim = () => store.claim(delivery!.id, delivery!.dispatchId!, 10_000);
    expect((await store.claim(delivery!.id, '00000000-0000-7000-8000-000000000000', 1)).kind).toBe('stale');
    const first = await claim();
    expect(first.kind).toBe('claimed');
    expect((await claim()).kind).toBe('busy');
    await api.db.client.delivery.update({ where: { id: delivery!.id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    const second = await claim();
    expect(second.kind).toBe('claimed');
    // Quem perdeu o lease nao conclui, mas a tentativa dele fica no historico.
    if (first.kind !== 'claimed' || second.kind !== 'claimed') throw new Error();
    const result = { outcome: 'SUCCESS' as const, startedAt: new Date(), durationMs: 1 };
    expect(await store.finish(first.delivery, result)).toBeNull();
    expect(await store.finish(second.delivery, result)).toMatchObject({ status: 'DELIVERED' });
    expect((await claim()).kind).toBe('stale');
    expect(await api.db.client.deliveryAttempt.count({ where: { deliveryId: delivery!.id } })).toBe(2);
  });

  it('dead-letter de despacho antigo nao mata entrega ja redespachada nem com lease valido', async () => {
    const { ids, event } = await route({});
    await publish(event('A'));
    const [delivery] = await deliveriesOf(ids[0]!);
    expect(await store.markDead(delivery!.id, '00000000-0000-7000-8000-000000000000', 'x')).toBe('stale');
    await store.claim(delivery!.id, delivery!.dispatchId!, 10_000);
    expect(await store.markDead(delivery!.id, delivery!.dispatchId!, 'x')).toBe('busy');
    await api.db.client.delivery.update({ where: { id: delivery!.id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    expect(await store.markDead(delivery!.id, delivery!.dispatchId!, 'tentativas esgotadas')).toMatchObject({ status: 'DEAD', streamBlocked: true });
  });

  it('orderingMode nao muda com pendencias', async () => {
    const { ids, event } = await route({});
    await publish(event('A'));
    await expect(api.catalog.updateDestination('t', ids[0]!, { orderingMode: 'STRICT' })).rejects.toMatchObject({ code: 'destino-com-pendencias' });
    const [delivery] = await deliveriesOf(ids[0]!);
    await attempt(delivery!.id, 'SUCCESS');
    await expect(api.catalog.updateDestination('t', ids[0]!, { orderingMode: 'STRICT' })).resolves.toBeTruthy();
  });

  it('corrida na fronteira: concluir a ultima enquanto chega outra nunca deixa WAITING esquecida', async () => {
    const { ids, event } = await route({});
    const keys = Array.from({ length: 200 }, (_, i) => `K${i}`);
    for (let at = 0; at < keys.length; at += 20) {
      await Promise.all(
        keys.slice(at, at + 20).map(async (key) => {
          await publish(event(key));
          const { inFlightDeliveryId } = await streamOf(ids[0]!, key);
          await Promise.all([attempt(inFlightDeliveryId!, 'SUCCESS'), publish(event(key))]);
        }),
      );
    }
    // Toda segunda entrega precisa ocupar o proprio stream, tenha chegado antes ou depois da conclusao.
    const [row] = await api.db.client.$queryRaw<{ esquecidas: number; ocupando: number }[]>`
      SELECT count(*) FILTER (WHERE d.status = 'WAITING')::int AS esquecidas, count(*) FILTER (WHERE d.status = 'PENDING' AND s.in_flight_delivery_id = d.id)::int AS ocupando
        FROM deliveries d JOIN streams s ON s.id = d.stream_id WHERE d.destination_id = ${ids[0]!}::uuid AND d.seq = 2`;
    expect(row).toEqual({ esquecidas: 0, ocupando: keys.length });
  });

  it('corrida: ingestao e conclusao simultaneas nunca esquecem WAITING nem deixam duas em andamento', async () => {
    const { ids, event } = await route({}, { orderingMode: 'STRICT' });
    const total = 300;
    const delivered: Record<string, number[]> = { [ids[0]!]: [], [ids[1]!]: [] };
    let maxInFlight = 0;
    let producing = true;

    const producers = Array.from({ length: 6 }, async (_, p) => {
      for (let i = p; i < total; i += 6) expect((await publish(event('A'))).statusCode).toBe(202);
    });
    // Conclui o mais rapido possivel, para que a liberacao do stream concorra com a insercao seguinte.
    const consumers = ids.map(async (destinationId) => {
      for (;;) {
        const rows = await api.db.client.$queryRaw<{ id: string; seq: number }[]>`
          SELECT id, seq::int AS seq FROM deliveries WHERE destination_id = ${destinationId}::uuid AND status NOT IN ('WAITING', 'DELIVERED')`;
        maxInFlight = Math.max(maxInFlight, rows.length);
        if (rows[0]) {
          await attempt(rows[0].id, 'SUCCESS');
          delivered[destinationId]!.push(rows[0].seq);
        } else if (!producing) return;
      }
    });
    await Promise.all(producers);
    producing = false;
    await Promise.all(consumers);

    const sequence = Array.from({ length: total }, (_, i) => i + 1);
    for (const id of ids) {
      expect(delivered[id]).toEqual(sequence);
      expect(await api.db.client.delivery.count({ where: { destinationId: id, status: { not: 'DELIVERED' } } })).toBe(0);
    }
    expect(maxInFlight).toBe(1);
    expect(await api.db.client.stream.count({ where: { destinationId: { in: ids }, inFlightDeliveryId: { not: null } } })).toBe(0);
  });
});
