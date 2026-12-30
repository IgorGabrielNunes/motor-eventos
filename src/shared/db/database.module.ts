import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { Env } from '../../config/env.js';
import { ENV } from '../tokens.js';
import { Database } from './database.js';

@Global()
@Module({
  providers: [{ provide: Database, inject: [ENV], useFactory: (env: Env) => new Database(env.DATABASE_URL, env.DATABASE_POOL_MAX) }],
  exports: [Database],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(Database) private readonly db: Database) {}
  async onApplicationShutdown(): Promise<void> {
    await this.db.close();
  }
}
