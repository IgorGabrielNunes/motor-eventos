import { Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger as NestPinoLogger } from 'nestjs-pino';
import { AuthModule } from '../modules/auth/auth.module.js';
import { CatalogModule } from '../modules/catalog/catalog.module.js';
import { HealthController } from '../modules/observability/health.controller.js';
import type { ReadinessCheck } from '../modules/observability/ops-server.js';
import { CoreModule } from '../shared/core.module.js';
import { Database } from '../shared/db/database.js';
import { DatabaseModule } from '../shared/db/database.module.js';
import { ProblemFilter } from '../shared/http/problem.filter.js';
import { RedisModule } from '../shared/redis.module.js';
import { READINESS } from '../shared/tokens.js';
import type { Runtime } from './bootstrap.js';

@Module({})
class ApiModule {
  static forRoot(runtime: Runtime): DynamicModule {
    return {
      module: ApiModule,
      imports: [CoreModule.forRoot(runtime), DatabaseModule, RedisModule, CatalogModule, AuthModule],
      controllers: [HealthController],
      providers: [
        // So o Postgres: com RabbitMQ ou Redis fora, a API deve continuar aceitando eventos.
        { provide: READINESS, inject: [Database], useFactory: (db: Database): ReadinessCheck[] => [{ name: 'postgres', check: () => db.ping() }] },
      ],
    };
  }
}

export async function createApi(runtime: Runtime): Promise<{ app: NestFastifyApplication; checks: ReadinessCheck[] }> {
  const app = await NestFactory.create<NestFastifyApplication>(ApiModule.forRoot(runtime), new FastifyAdapter({ trustProxy: runtime.env.TRUST_PROXY.length ? runtime.env.TRUST_PROXY : false }), { bufferLogs: true });
  app.useLogger(app.get(NestPinoLogger));
  app.useGlobalFilters(new ProblemFilter(runtime.logger));
  return { app, checks: app.get<ReadinessCheck[]>(READINESS) };
}
