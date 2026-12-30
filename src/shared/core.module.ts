import { Global, Module, type DynamicModule } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import type { Runtime } from '../entrypoints/bootstrap.js';
import { Metrics } from '../modules/observability/metrics.js';
import { ENV, LOGGER, REGISTRY } from './tokens.js';

@Global()
@Module({})
export class CoreModule {
  static forRoot({ env, logger, registry }: Runtime): DynamicModule {
    return {
      module: CoreModule,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: {
            logger,
            // Sem headers, corpo nem query string: qualquer um deles pode carregar segredo.
            serializers: {
              req: (req: { method: string; url: string }) => ({ method: req.method, path: req.url.split('?')[0] }),
              res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
            },
            autoLogging: { ignore: (req) => (req.url ?? '').startsWith('/health') },
          },
        }),
      ],
      providers: [
        { provide: ENV, useValue: env },
        { provide: LOGGER, useValue: logger },
        { provide: REGISTRY, useValue: registry },
        { provide: Metrics, useValue: new Metrics(registry) },
      ],
      exports: [ENV, LOGGER, REGISTRY, Metrics],
    };
  }
}
