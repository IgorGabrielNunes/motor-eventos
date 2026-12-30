import { Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger as NestPinoLogger } from 'nestjs-pino';
import { Connection } from 'rabbitmq-client';
import { BrokerModule } from '../shared/broker/broker.module.js';
import { CoreModule } from '../shared/core.module.js';
import { runEntrypoint, type Runtime } from './bootstrap.js';

@Module({})
class JobWorkerModule {
  static forRoot(runtime: Runtime): DynamicModule {
    return { module: JobWorkerModule, imports: [CoreModule.forRoot(runtime), BrokerModule] };
  }
}

await runEntrypoint('job-worker', async (runtime) => {
  const app = await NestFactory.createApplicationContext(JobWorkerModule.forRoot(runtime), { bufferLogs: true });
  app.useLogger(app.get(NestPinoLogger));
  const broker = app.get(Connection);
  return { app, checks: [{ name: 'rabbitmq', check: () => broker.onConnect(1_500) }] };
});
