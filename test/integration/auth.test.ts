import { Redis } from 'ioredis';
import { importJWK, SignJWT, UnsecuredJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEAD_REDIS, startApi, type TestApi } from './support/api.js';
import { jwksEnv, signingJwk } from './support/env.js';

const active = signingJwk();
const previous = signingJwk();
const unknown = signingJwk();

describe('autenticacao', () => {
  let api: TestApi;
  let client: Awaited<ReturnType<TestApi['login']>>;
  beforeAll(async () => {
    api = await startApi({ JWT_PRIVATE_JWKS: jwksEnv(active, previous), CLIENT_CACHE_TTL_MS: '200' });
    client = await api.login({ scopes: ['events:read'] });
  });
  afterAll(() => api.close());

  /** Rota protegida que existe em toda etapa: sem politica = 403; com token recusado = 401. */
  const probe = (token?: string) => api.inject({ method: 'GET', url: '/v1/ping', headers: token ? { authorization: `Bearer ${token}` } : {} });

  type Claims = { iss?: string; aud?: string; exp?: number; nbf?: number; typ?: string; kid?: string; jwk?: typeof active };
  const forge = async (over: Claims = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const jwk = over.jwk ?? active;
    return new SignJWT({ client_id: client.id, scope: 'events:read' })
      .setProtectedHeader({ alg: 'ES256', kid: over.kid ?? jwk.kid, typ: over.typ ?? 'at+jwt' })
      .setIssuer(over.iss ?? 'http://motor.teste')
      .setAudience(over.aud ?? 'motor-eventos')
      .setIssuedAt(now)
      .setNotBefore(over.nbf ?? now)
      .setExpirationTime(over.exp ?? now + 60)
      .sign(await importJWK(jwk as never, 'ES256'));
  };

  it('aceita token valido, inclusive da segunda chave ativa', async () => {
    expect((await probe(client.token)).statusCode).toBe(200);
    expect((await probe(await forge())).statusCode).toBe(200);
    expect((await probe(await forge({ jwk: previous }))).statusCode).toBe(200);
  });

  it.each<[string, Claims]>([
    ['expirado', { exp: Math.floor(Date.now() / 1000) - 60 }],
    ['ainda nao valido', { nbf: Math.floor(Date.now() / 1000) + 600 }],
    ['aud errado', { aud: 'outro' }],
    ['iss errado', { iss: 'http://outro' }],
    ['tipo errado', { typ: 'JWT' }],
    ['chave desconhecida', { jwk: unknown }],
    ['chave desconhecida com kid valido', { jwk: unknown, kid: active.kid }],
  ])('recusa token %s', async (_, claims) => {
    expect((await probe(await forge(claims))).statusCode).toBe(401);
  });

  it('recusa alg none e HS256 assinado com a chave publica', async () => {
    const claims = { client_id: client.id, scope: 'admin' };
    const none = new UnsecuredJWT(claims).setIssuer('http://motor.teste').setAudience('motor-eventos').setIssuedAt().setExpirationTime('1m').encode();
    expect((await probe(none)).statusCode).toBe(401);
    const jwks = (await api.inject({ method: 'GET', url: '/.well-known/jwks.json' })).body;
    const hs = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid: active.kid, typ: 'at+jwt' }).setIssuer('http://motor.teste').setAudience('motor-eventos').setIssuedAt().setExpirationTime('1m').sign(new TextEncoder().encode(jwks));
    expect((await probe(hs)).statusCode).toBe(401);
  });

  it('sem token responde 401 em problem+json', async () => {
    const response = await probe();
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.headers['www-authenticate']).toBe('Bearer');
  });

  it('JWKS publica as duas chaves sem o componente privado', async () => {
    const { keys } = (await api.inject({ method: 'GET', url: '/.well-known/jwks.json' })).json<{ keys: Record<string, string>[] }>();
    expect(keys.map((k) => k['kid'])).toEqual([active.kid, previous.kid]);
    expect(JSON.stringify(keys)).not.toContain('"d"');
  });

  it('emite token por formulario e por Basic, com TTL de 10 minutos', async () => {
    const form = await api.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}` },
      payload: 'grant_type=client_credentials',
    });
    expect(form.json()).toMatchObject({ token_type: 'Bearer', expires_in: 600, scope: 'events:read' });
    expect(form.headers['cache-control']).toBe('no-store');
  });

  it('recusa secret errado, cliente inexistente e escopo nao concedido', async () => {
    const request = (payload: object) => api.inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'client_credentials', ...payload } });
    expect((await request({ client_id: client.id, client_secret: 'x' })).json()).toMatchObject({ status: 401, error: 'invalid_client' });
    expect((await request({ client_id: 'nao-uuid', client_secret: 'x' })).statusCode).toBe(401);
    expect((await request({ client_id: client.id, client_secret: client.secret, scope: 'admin' })).json()).toMatchObject({ status: 400, error: 'invalid_scope' });
  });

  it('rotacao mantem o secret antigo valido na janela e o expira depois', async () => {
    const target = await api.login({});
    const { secret } = await api.catalog.rotateClientSecret('teste', target.id);
    await expect(api.tokenFor(target.id, target.secret)).resolves.toBeTruthy();
    await expect(api.tokenFor(target.id, secret)).resolves.toBeTruthy();
    await api.db.client.client.update({ where: { id: target.id }, data: { prevSecretExpiresAt: new Date(Date.now() - 1000) } });
    await expect(api.tokenFor(target.id, target.secret)).rejects.toThrow(/401/);
    await expect(api.tokenFor(target.id, secret)).resolves.toBeTruthy();
  });

  it('bloqueio do cliente derruba token ainda valido apos o cache', async () => {
    const target = await api.login({ scopes: ['events:read'] });
    expect((await probe(target.token)).statusCode).toBe(200);
    await api.catalog.disableClient('teste', target.id);
    await new Promise((r) => setTimeout(r, 250));
    expect((await probe(target.token)).statusCode).toBe(401);
    await expect(api.tokenFor(target.id, target.secret)).rejects.toThrow(/401/);
  });

  it('escopo retirado do cadastro vale para token ja emitido', async () => {
    const target = await api.login({ scopes: ['events:read'] });
    await api.db.client.client.update({ where: { id: target.id }, data: { scopes: ['events:publish'] } });
    await new Promise((r) => setTimeout(r, 250));
    expect((await probe(target.token)).statusCode).toBe(403);
  });
});

describe('limite de requisicoes', () => {
  it('limita /oauth/token por IP, com Redis e sem ele', async () => {
    for (const redis of [undefined, DEAD_REDIS]) {
      const api = await startApi({ RATE_LIMIT_TOKEN_PER_MINUTE: '3', ...(redis ? { REDIS_URL: redis } : {}) });
      const ip = `10.9.${redis ? 1 : 0}.${Math.floor(Math.random() * 250)}`;
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) {
        const response = await api.inject({ method: 'POST', url: '/oauth/token', remoteAddress: ip, payload: { grant_type: 'client_credentials', client_id: `x${i}`, client_secret: 'y' } });
        codes.push(response.statusCode);
        if (response.statusCode === 429) expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
      }
      expect(codes).toEqual([401, 401, 401, 429, 429]);
      if (!redis) expect(await api.app.get(Redis).exists(`rl:token-ip:${ip}`)).toBe(1);
      await api.close();
    }
  });
});
