import { Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger as NestPinoLogger } from 'nestjs-pino';
import { HealthController } from '../modules/observability/health.controller.js';
import type { ReadinessCheck } from '../modules/observability/ops-server.js';
import { CoreModule } from '../shared/core.module.js';
import { ProblemFilter } from '../shared/http/problem.filter.js';
import { RedisModule } from '../shared/redis.module.js';
import { READINESS } from '../shared/tokens.js';
import type { Runtime } from './bootstrap.js';

@Module({})
class ApiModule {
  static forRoot(runtime: Runtime): DynamicModule {
    return {
      module: ApiModule,
      imports: [CoreModule.forRoot(runtime), RedisModule],
      controllers: [HealthController],
      providers: [{ provide: READINESS, useValue: [] satisfies ReadinessCheck[] }],
    };
  }
}

export async function createApi(runtime: Runtime): Promise<{ app: NestFastifyApplication; checks: ReadinessCheck[] }> {
  const app = await NestFactory.create<NestFastifyApplication>(ApiModule.forRoot(runtime), new FastifyAdapter({ trustProxy: false }), { bufferLogs: true });
  app.useLogger(app.get(NestPinoLogger));
  app.useGlobalFilters(new ProblemFilter(runtime.logger));
  return { app, checks: app.get<ReadinessCheck[]>(READINESS) };
}
