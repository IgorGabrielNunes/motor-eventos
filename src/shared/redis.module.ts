import { Global, Module, type OnApplicationShutdown, Inject } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { Env } from '../config/env.js';
import type { Logger } from './logger.js';
import { ENV, LOGGER } from './tokens.js';

/**
 * Redis e descartavel: falha rapido e quem chama usa o caminho local.
 * Sem fila offline, senao comandos acumulam e travam a ingestao enquanto ele esta fora.
 */
export function createRedis(url: string, logger: Logger): Redis {
  const redis = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 250,
    connectTimeout: 2_000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 3_000),
  });
  let down = false;
  redis.on('error', (err: Error) => {
    if (!down) logger.warn({ err }, 'redis indisponivel; usando estado local');
    down = true;
  });
  redis.on('ready', () => {
    if (down) logger.info('redis recuperado');
    down = false;
  });
  return redis;
}

@Global()
@Module({
  providers: [{ provide: Redis, inject: [ENV, LOGGER], useFactory: (env: Env, logger: Logger) => createRedis(env.REDIS_URL, logger) }],
  exports: [Redis],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(Redis) private readonly redis: Redis) {}
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
