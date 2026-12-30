import { Module } from '@nestjs/common';
import { Database } from '../../shared/db/database.js';
import type { Logger } from '../../shared/logger.js';
import { LOGGER } from '../../shared/tokens.js';
import { AuthModule } from '../auth/auth.module.js';
import { SchemaValidator } from '../catalog/schema-validator.js';
import { MessageStore } from '../ingestion/infra/message-store.js';
import { Metrics } from '../observability/metrics.js';
import { currentTraceparent } from '../observability/tracing.js';
import { JobsController } from './http/jobs.controller.js';
import { JobStore, type FinishedJob } from './infra/job-store.js';
import { JobService } from './job.service.js';

export function createJobStore(db: Database, metrics: Metrics, logger: Logger): JobStore {
  return new JobStore(db, new MessageStore(db), ({ id, definition, status, error }: FinishedJob) => {
    metrics.jobsFinished.inc({ definition, status });
    logger[status === 'FAILED' ? 'error' : 'info']({ jobId: id, definition, status, reason: error }, 'job terminou');
  });
}

@Module({
  imports: [AuthModule],
  controllers: [JobsController],
  providers: [
    {
      provide: JobService,
      inject: [Database, SchemaValidator, Metrics, LOGGER],
      useFactory: (db: Database, schemas: SchemaValidator, metrics: Metrics, logger: Logger) => new JobService(db, createJobStore(db, metrics, logger), schemas, logger, currentTraceparent),
    },
  ],
  exports: [JobService],
})
export class JobsModule {}
