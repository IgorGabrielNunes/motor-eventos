import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type TestApi } from './support/api.js';

describe('catalogo', () => {
  let api: TestApi;
  beforeAll(async () => {
    api = await startApi();
  });
  afterAll(() => api.close());

  it('versao publicada e imutavel, inclusive direto no banco', async () => {
    const type = await api.catalog.registerEventType('ana', { name: 'rh.admissao', version: '1', schema: { type: 'object' } });
    await expect(api.catalog.registerEventType('ana', { name: 'rh.admissao', version: '1', schema: {} })).rejects.toMatchObject({ status: 409 });
    await expect(api.db.client.$executeRaw`UPDATE event_types SET schema = '{}' WHERE id = ${type.id}::uuid`).rejects.toThrow(/imutavel/);
    await expect(api.db.client.$executeRaw`UPDATE event_types SET status = 'DEPRECATED' WHERE id = ${type.id}::uuid`).resolves.toBe(1);
  });

  it('recusa schema que nao compila, $ref remoto e prefixo reservado', async () => {
    await expect(api.catalog.registerEventType('ana', { name: 'a.b', version: '1', schema: { type: 'nada' } })).rejects.toMatchObject({ status: 422 });
    await expect(api.catalog.registerEventType('ana', { name: 'a.b', version: '1', schema: { $ref: 'http://evil/x.json' } })).rejects.toMatchObject({ status: 422 });
    await expect(api.catalog.registerEventType('ana', { name: 'motor.x', version: '1', schema: {} })).rejects.toMatchObject({ status: 400 });
  });

  it('destino fora da allowlist e recusado', async () => {
    for (const url of ['http://evil.com', 'http://169.254.169.254/latest', 'file:///etc/passwd']) {
      await expect(api.catalog.createDestination('ana', { name: 'mau', url })).rejects.toMatchObject({ status: 422, code: 'destino-nao-permitido' });
    }
  });

  it('secret do destino fica cifrado e nao aparece na auditoria', async () => {
    const { destination, secret } = await api.catalog.createDestination('ana', { name: 'crm', url: 'http://crm.intranet.local/hook' });
    const { secret: rotated } = await api.catalog.updateDestination('bia', destination.id, { rotateSecret: true, timeoutMs: 5000 });
    const rows = await api.db.client.$queryRaw<{ dump: string }[]>`SELECT (SELECT string_agg(d::text, ' ') FROM destinations d) || (SELECT string_agg(a::text, ' ') FROM audit_log a) AS dump`;
    expect(rows[0]!.dump).not.toContain(secret);
    expect(rows[0]!.dump).not.toContain(rotated);
    const log = await api.db.client.auditLog.findMany({ where: { targetId: destination.id }, orderBy: { id: 'asc' } });
    expect(log.map((l) => [l.actor, l.action])).toEqual([['ana', 'destination.create'], ['bia', 'destination.rotate']]);
    expect(JSON.stringify(log)).not.toMatch(/secretEnc/i);
  });

  it('auditoria aceita somente insercao', async () => {
    await expect(api.db.client.$executeRaw`DELETE FROM audit_log`).rejects.toThrow(/somente insercao/);
    await expect(api.db.client.$executeRaw`UPDATE audit_log SET actor = 'x'`).rejects.toThrow(/somente insercao/);
  });
});
