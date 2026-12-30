import { Registry } from 'prom-client';
import { z } from 'zod';
import { createCatalog } from '../modules/catalog/catalog.module.js';
import { JobService } from '../modules/jobs/job.service.js';
import { createJobStore } from '../modules/jobs/jobs.module.js';
import { SchemaValidator } from '../modules/catalog/schema-validator.js';
import { Metrics } from '../modules/observability/metrics.js';
import { createLogger } from '../shared/logger.js';
import { runCli } from './context.js';

/** Fixos para o README e o executor de exemplo poderem cita-los. */
const CLIENT_ID = '00000000-0000-7000-8000-0000000000a1';
const EXECUTOR_CLIENT_ID = '00000000-0000-7000-8000-0000000000a2';
const EVENT = { eventType: 'financeiro.titulo.baixado', version: '1' };

const secrets = z.object({ SEED_CLIENT_SECRET: z.string().min(32), SEED_EXECUTOR_CLIENT_SECRET: z.string().min(32), SEED_DESTINATION_SECRET: z.string(), SEED_EXECUTOR_SECRET: z.string() });

/** Dados de desenvolvimento. Roda a cada subida do compose e nao altera nada se ja existirem. */
await runCli(async ({ env, db }) => {
  if (env.NODE_ENV === 'production') throw new Error('O seed cria credenciais conhecidas: proibido em producao');
  if (await db.client.client.findUnique({ where: { id: CLIENT_ID } })) return void process.stdout.write('seed ja aplicado\n');
  const secret = secrets.parse(process.env);
  const catalog = createCatalog(env, db);
  const logger = createLogger('seed', 'warn');
  const jobs = new JobService(db, createJobStore(db, new Metrics(new Registry()), logger), new SchemaValidator(), logger, () => null);
  const actor = 'seed';

  await catalog.registerEventType(actor, {
    name: EVENT.eventType,
    version: EVENT.version,
    schema: {
      type: 'object',
      required: ['tituloId', 'valor'],
      properties: { tituloId: { type: 'integer' }, valor: { type: 'string', pattern: '^\\d+\\.\\d{2}$' }, simular: { enum: ['400', '500', 'timeout'] } },
      additionalProperties: false,
    },
  });
  const { destination } = await catalog.createDestination(actor, { name: 'destino-exemplo', url: 'http://destino-exemplo:4000/eventos', timeoutMs: 5_000, concurrency: 20, secret: secret.SEED_DESTINATION_SECRET });
  await catalog.createSubscription(actor, { ...EVENT, destinationId: destination.id });

  const executor = (name: string, path: string) => catalog.createDestination(actor, { name, url: `http://executor-exemplo:4100${path}`, secret: secret.SEED_EXECUTOR_SECRET });
  const [prices, closing] = [await executor('executor-listapreco', '/listapreco'), await executor('executor-fechamento', '/fechamento')];
  await catalog.createClient(actor, { name: 'executor-exemplo', scopes: ['jobs:callback'] }, { id: EXECUTOR_CLIENT_ID, secret: secret.SEED_EXECUTOR_CLIENT_SECRET });
  await jobs.registerDefinition(actor, {
    name: 'listapreco.recalculo',
    mode: 'CHUNKED',
    destinationId: prices.destination.id,
    maxConcurrency: 4,
    executorMaxConcurrency: 4,
    paramsSchema: { type: 'object', required: ['lista'], properties: { lista: { type: 'string' }, reajuste: { type: 'number' } }, additionalProperties: false },
  });
  await jobs.registerDefinition(actor, {
    name: 'estoque.fechamento',
    mode: 'ASYNC',
    destinationId: closing.destination.id,
    executorClientId: EXECUTOR_CLIENT_ID,
    heartbeatTimeoutMs: 30_000,
    concurrencyPolicy: 'REJECT',
    paramsSchema: { type: 'object', properties: { segundos: { type: 'integer', minimum: 1, maximum: 3600 } }, additionalProperties: false },
  });

  // Por ultimo: e o marcador de que o seed terminou.
  await catalog.createClient(
    actor,
    { name: 'erp-exemplo', scopes: ['events:publish', 'events:read', 'deliveries:replay', 'jobs:run', 'jobs:read'], eventTypes: ['financeiro.*'], sources: ['erp/financeiro'], jobDefinitions: ['*'] },
    { id: CLIENT_ID, secret: secret.SEED_CLIENT_SECRET },
  );
  process.stdout.write('seed aplicado\n');
});
