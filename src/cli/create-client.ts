import { parseArgs } from 'node:util';
import type { Scope } from '../modules/auth/domain/principal.js';
import { createCatalog } from '../modules/catalog/catalog.module.js';
import { runCli } from './context.js';

/** Cria o primeiro administrador; dali em diante, use a mutation createClient. */
await runCli(async ({ env, db }) => {
  const { values } = parseArgs({ options: { name: { type: 'string' }, scopes: { type: 'string', default: 'admin' } } });
  if (!values.name) throw new Error('Uso: node dist/cli/create-client.js --name <nome> [--scopes admin,events:read]');
  const { client, secret } = await createCatalog(env, db).createClient('cli', { name: values.name, scopes: values.scopes.split(',') as Scope[] });
  process.stdout.write(`client_id=${client.id}\nclient_secret=${secret}\nGuarde o secret: ele nao sera exibido de novo.\n`);
});
