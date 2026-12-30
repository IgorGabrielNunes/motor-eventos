import { Module } from '@nestjs/common';
import { Database } from '../../shared/db/database.js';
import type { Logger } from '../../shared/logger.js';
import { LOGGER } from '../../shared/tokens.js';
import { AuthModule } from '../auth/auth.module.js';
import { SchemaValidator } from '../catalog/schema-validator.js';
import { Metrics } from '../observability/metrics.js';
import { currentTraceparent } from '../observability/tracing.js';
import { EventsController } from './http/events.controller.js';
import { MessageStore } from './infra/message-store.js';
import { PublishEvent } from './publish-event.js';

@Module({
  imports: [AuthModule],
  controllers: [EventsController],
  providers: [
    { provide: MessageStore, inject: [Database], useFactory: (db: Database) => new MessageStore(db) },
    {
      provide: PublishEvent,
      inject: [MessageStore, SchemaValidator, Metrics, LOGGER],
      useFactory: (store: MessageStore, schemas: SchemaValidator, metrics: Metrics, logger: Logger) => new PublishEvent(store, schemas, metrics, logger, currentTraceparent),
    },
  ],
  exports: [PublishEvent],
})
export class IngestionModule {}
