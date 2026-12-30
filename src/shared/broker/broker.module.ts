import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Connection } from 'rabbitmq-client';
import { need, type Env } from '../../config/env.js';
import type { Logger } from '../logger.js';
import { ENV, LOGGER } from '../tokens.js';

export function createBroker(url: string, name: string, logger: Logger): Connection {
  const connection = new Connection({ url, connectionName: name, acquireTimeout: 10_000, retryLow: 500, retryHigh: 10_000, heartbeat: 20 });
  connection.on('error', (err: unknown) => logger.warn({ err }, 'conexao com o RabbitMQ com erro; reconectando'));
  connection.on('connection', () => logger.info('conectado ao RabbitMQ'));
  connection.on('connection.blocked', (reason) => logger.warn({ reason }, 'RabbitMQ bloqueou publicacoes'));
  return connection;
}

@Global()
@Module({
  providers: [
    {
      provide: Connection,
      inject: [ENV, LOGGER],
      useFactory: (env: Env, logger: Logger) => createBroker(need(env, 'RABBITMQ_URL'), logger.bindings()['service'] as string, logger),
    },
  ],
  exports: [Connection],
})
export class BrokerModule implements OnApplicationShutdown {
  constructor(@Inject(Connection) private readonly connection: Connection) {}
  /** Fecha por ultimo: consumidores e publicadores param em beforeApplicationShutdown. */
  async onApplicationShutdown(): Promise<void> {
    await this.connection.close();
  }
}
