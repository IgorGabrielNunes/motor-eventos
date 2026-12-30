import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { servePanel } from '../../src/shared/http/panel.js';
import { can, openSession } from '../../web/src/api.js';
import en from '../../web/src/locales/en.json' with { type: 'json' };
import ptBR from '../../web/src/locales/pt-BR.json' with { type: 'json' };

describe('arquivos do painel', () => {
  it('serve com CSP estrita e nao entrega nada fora da pasta', async () => {
    const root = mkdtempSync(join(tmpdir(), 'painel-'));
    const dir = join(root, 'web');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(root, 'segredo.html'), 'segredo');
    writeFileSync(join(dir, 'index.html'), '<html></html>');
    writeFileSync(join(dir, 'assets/index-abc.js'), '1');
    writeFileSync(join(dir, 'assets/index-abc.js.map'), 'mapa');
    const app = fastify();
    servePanel(app, dir);
    const page = await app.inject('/painel/');
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-security-policy']).toMatch(/default-src 'none'; script-src 'self';/);
    expect(page.headers['content-security-policy']).not.toMatch(/unsafe/);
    expect(page.headers['cache-control']).toBe('no-cache');
    expect((await app.inject('/painel/assets/index-abc.js')).headers['cache-control']).toMatch(/immutable/);
    expect((await app.inject('/painel')).headers['location']).toBe('/painel/');
    for (const url of ['/painel/../segredo.html', '/painel/%2e%2e/segredo.html', '/painel/assets/index-abc.js.map']) expect((await app.inject(url)).statusCode).toBe(404);
  });
  it('sem build do painel a API sobe do mesmo jeito', async () => {
    const app = fastify();
    servePanel(app, '/nao/existe');
    expect((await app.inject('/painel/')).statusCode).toBe(404);
  });
});

describe('sessao do painel', () => {
  const json = (status: number, body: object) => Promise.resolve(new Response(JSON.stringify(body), { status }));
  const server = (reply: (path: string, token: string | null) => Promise<Response>) =>
    vi.fn((path: string, init: RequestInit) => reply(path, new Headers(init.headers).get('authorization'))) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  const tokens = (http: ReturnType<typeof vi.fn>) => http.mock.calls.filter(([path]) => path === '/oauth/token').length;

  it('consultas simultaneas com token vencido renovam uma vez', async () => {
    let issued = 0;
    const http = server((path, token) => (path === '/oauth/token' ? json(200, { access_token: `t${++issued}`, expires_in: issued === 1 ? 0 : 600, scope: 'jobs:read' }) : json(200, { data: token })));
    const session = await openSession('id', 'segredo', http);
    expect(await Promise.all([1, 2, 3].map(() => session.query('{x}')))).toEqual(['Bearer t2', 'Bearer t2', 'Bearer t2']);
    expect(tokens(http)).toBe(2);
    expect([can(session, 'jobs:read'), can(session, 'events:read')]).toEqual([true, false]);
  });
  it('token recusado renova uma unica vez e, se continuar, encerra com erro', async () => {
    const http = server((path) => (path === '/oauth/token' ? json(200, { access_token: 't', expires_in: 600, scope: 'admin' }) : json(200, { errors: [{ message: 'x', extensions: { code: 'nao-autenticado' } }] })));
    const session = await openSession('id', 'segredo', http);
    await expect(session.query('{x}')).rejects.toMatchObject({ code: 'nao-autenticado' });
    expect(tokens(http)).toBe(2);
    expect(can(session, 'qualquer')).toBe(true);
  });
  it('credencial recusada e API fora do ar sao erros diferentes', async () => {
    await expect(openSession('id', 'x', server(() => json(401, {})))).rejects.toMatchObject({ code: 'nao-autenticado' });
    await expect(openSession('id', 'x', server(() => Promise.reject(new TypeError('rede'))))).rejects.toMatchObject({ code: 'sem-conexao' });
  });
});

describe('traducoes', () => {
  const keys = (value: object, prefix = ''): string[] => Object.entries(value).flatMap(([k, v]) => (typeof v === 'object' ? keys(v as object, `${prefix}${k}.`) : `${prefix}${k}`));
  it('os idiomas tem as mesmas chaves e os mesmos parametros', () => {
    expect(keys(en)).toEqual(keys(ptBR));
    const params = (value: object) => JSON.stringify(value).match(/"[^"]+":"[^"]*"/g)!.map((s) => [...new Set(s.match(/\{\w+\}/g))].join());
    expect(params(en)).toEqual(params(ptBR));
  });
});
