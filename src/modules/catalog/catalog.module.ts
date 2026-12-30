import { Global, Module } from '@nestjs/common';
import { need, type Env } from '../../config/env.js';
import { ClientSecrets } from '../../shared/crypto/client-secret.js';
import { SecretBox } from '../../shared/crypto/secret-box.js';
import { Database } from '../../shared/db/database.js';
import { EgressPolicy } from '../../shared/egress/policy.js';
import { ENV } from '../../shared/tokens.js';
import { CatalogService } from './catalog.service.js';
import { SchemaValidator } from './schema-validator.js';

export function createCatalog(env: Env, db: Database, schemas = new SchemaValidator()): CatalogService {
  return new CatalogService(db, {
    schemas,
    egress: createEgressPolicy(env),
    box: new SecretBox(need(env, 'ENCRYPTION_KEYS')),
    secrets: new ClientSecrets(need(env, 'SECRET_PEPPER')),
    rotationOverlapHours: env.SECRET_ROTATION_OVERLAP_HOURS,
  });
}

export const createEgressPolicy = (env: Env): EgressPolicy =>
  new EgressPolicy({ hosts: env.EGRESS_ALLOWED_HOSTS, cidrs: env.EGRESS_ALLOWED_CIDRS, allowLoopback: env.EGRESS_ALLOW_LOOPBACK });

@Global()
@Module({
  providers: [
    { provide: SchemaValidator, useFactory: () => new SchemaValidator() },
    { provide: CatalogService, inject: [ENV, Database, SchemaValidator], useFactory: createCatalog },
  ],
  exports: [CatalogService, SchemaValidator],
})
export class CatalogModule {}
