import { once } from 'node:events';
import { Redis } from 'ioredis';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createApi } from '../../../src/entrypoints/api.app.js';
import { CatalogService, type CreateClientInput } from '../../../src/modules/catalog/catalog.service.js';
import { Database } from '../../../src/shared/db/database.js';
import { runtimeFor, testVars, type TestVars } from './env.js';

/** Porta sem servico: simula Redis fora do ar desde o inicio. */
export const DEAD_REDIS = 'redis://127.0.0.1:1';

export type TestApi = Awaited<ReturnType<typeof startApi>>;

export async function startApi(overrides: TestVars = {}) {
  const vars = await testVars(overrides);
  const { app } = await createApi(runtimeFor('api', vars));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const redis = app.get(Redis);
  // Sem fila offline, os primeiros comandos cairiam no limitador local antes de a conexao abrir.
  if (vars['REDIS_URL'] !== DEAD_REDIS && redis.status !== 'ready') await once(redis, 'ready');
  const catalog = app.get(CatalogService);

  const inject = (options: Parameters<NestFastifyApplication['inject']>[0]) => app.inject(options as never);
  const tokenFor = async (id: string, secret: string, scope?: string): Promise<string> => {
    const response = await inject({ method: 'POST', url: '/oauth/token', payload: { grant_type: 'client_credentials', client_id: id, client_secret: secret, ...(scope ? { scope } : {}) } });
    if (response.statusCode !== 200) throw new Error(`token: ${response.statusCode} ${response.body}`);
    return response.json<{ access_token: string }>().access_token;
  };
  let sequence = 0;
  /** Cliente novo ja com token. */
  const login = async (input: Partial<CreateClientInput>) => {
    const { client, secret } = await catalog.createClient('teste', { name: `cliente-${++sequence}`, scopes: ['events:publish'], eventTypes: ['*'], sources: ['*'], jobDefinitions: ['*'], ...input });
    return { id: client.id, secret, token: await tokenFor(client.id, secret) };
  };
  return { app, vars, catalog, db: app.get(Database), inject, tokenFor, login, close: () => app.close() };
}
