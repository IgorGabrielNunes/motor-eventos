import { fileURLToPath } from 'node:url';
import { Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger as NestPinoLogger } from 'nestjs-pino';
import { ControlModule } from '../modules/graphql/graphql.module.js';
import { AuthModule } from '../modules/auth/auth.module.js';
import { CatalogModule } from '../modules/catalog/catalog.module.js';
import { IngestionModule } from '../modules/ingestion/ingestion.module.js';
import { JobsModule } from '../modules/jobs/jobs.module.js';
import { MAX_EVENT_BYTES } from '../modules/ingestion/domain/event.js';
import { HealthController } from '../modules/observability/health.controller.js';
import { StateMetrics } from '../modules/observability/state-metrics.js';
import { traceRequests } from '../shared/tracing.js';
import type { ReadinessCheck } from '../modules/observability/ops-server.js';
import { CoreModule } from '../shared/core.module.js';
import { Database } from '../shared/db/database.js';
import { DatabaseModule } from '../shared/db/database.module.js';
import { ProblemFilter } from '../shared/http/problem.filter.js';
import { RedisModule } from '../shared/redis.module.js';
import { servePanel } from '../shared/http/panel.js';
import { READINESS } from '../shared/tokens.js';
import type { Runtime } from './bootstrap.js';
import { OpenApiController } from './openapi.controller.js';

/** Gerado por `npm run build:web`. Sem ele, a API sobe normalmente e /painel responde 404. */
const PANEL_DIR = fileURLToPath(new URL('../web', import.meta.url));
/** Folga para espacos e nomes; o limite exato de 256 KB por evento e conferido no caso de uso. */
const BODY_LIMIT = MAX_EVENT_BYTES + 16 * 1024;
const BATCH_BODY_LIMIT = 8 * 1024 * 1024;

@Module({})
class ApiModule {
  static forRoot(runtime: Runtime): DynamicModule {
    return {
      module: ApiModule,
      imports: [CoreModule.forRoot(runtime), DatabaseModule, RedisModule, CatalogModule, AuthModule, IngestionModule, JobsModule, ControlModule],
      controllers: [HealthController, OpenApiController],
      providers: [
        // So o Postgres: com RabbitMQ ou Redis fora, a API deve continuar aceitando eventos.
        { provide: READINESS, inject: [Database], useFactory: (db: Database): ReadinessCheck[] => [{ name: 'postgres', check: () => db.ping() }] },
      ],
    };
  }
}

export async function createApi(runtime: Runtime): Promise<{ app: NestFastifyApplication; checks: ReadinessCheck[] }> {
  const adapter = new FastifyAdapter({ trustProxy: runtime.env.TRUST_PROXY.length ? runtime.env.TRUST_PROXY : false, bodyLimit: BODY_LIMIT });
  const fastify = adapter.getInstance();
  traceRequests(fastify);
  servePanel(fastify, PANEL_DIR);
  // Precisa existir antes de o Nest registrar as rotas.
  fastify.addHook('onRoute', (route) => {
    if (route.url === '/v1/events/batch') route.bodyLimit = BATCH_BODY_LIMIT;
  });
  fastify.addContentTypeParser('application/cloudevents+json', { parseAs: 'string' }, fastify.getDefaultJsonParser('error', 'error'));
  const app = await NestFactory.create<NestFastifyApplication>(ApiModule.forRoot(runtime), adapter, { bufferLogs: true });
  app.useLogger(app.get(NestPinoLogger));
  app.useGlobalFilters(new ProblemFilter(runtime.logger));
  new StateMetrics(runtime.registry, app.get(Database), runtime.logger);
  return { app, checks: app.get<ReadinessCheck[]>(READINESS) };
}
