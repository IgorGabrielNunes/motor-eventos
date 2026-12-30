import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { loadEnv, type Entrypoint, type Env } from '../../../src/config/env.js';
import { createLogger } from '../../../src/shared/logger.js';
import { createRegistry } from '../../../src/modules/observability/metrics.js';
import type { Runtime } from '../../../src/entrypoints/bootstrap.js';
import { TEMPLATE_DB } from './containers.js';

export function signingJwk() {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const kid = createHash('sha256').update(`${jwk.x}${jwk.y}`).digest('base64url');
  return { ...jwk, kid };
}
export const jwksEnv = (...keys: object[]) => Buffer.from(JSON.stringify({ keys })).toString('base64');

export async function createDatabase(): Promise<string> {
  const base = inject('postgresUrl');
  const name = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client(`${base}/postgres`);
  await admin.connect();
  try {
    // O template recusa clonagem concorrente enquanto outra copia usa a origem.
    await admin.query('SELECT pg_advisory_lock(42)');
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DB}`);
  } finally {
    await admin.end();
  }
  return `${base}/${name}`;
}

export type TestVars = Record<string, string>;

/** Configuracao completa de um ambiente isolado, valida para os quatro processos. */
export async function testVars(overrides: TestVars = {}): Promise<TestVars> {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    HOST: '127.0.0.1',
    PORT: '0',
    OPS_PORT: '0',
    DATABASE_URL: await createDatabase(),
    REDIS_URL: inject('redisUrl'),
    TOPOLOGY_SYNC_MS: '100',
    OUTBOX_POLL_MS: '20',
    JWT_PRIVATE_JWKS: jwksEnv(signingJwk()),
    JWT_ISSUER: 'http://motor.teste',
    SECRET_PEPPER: randomBytes(32).toString('hex'),
    ENCRYPTION_KEYS: `t1:${randomBytes(32).toString('base64')}`,
    EGRESS_ALLOWED_HOSTS: 'localhost,*.intranet.local',
    EGRESS_ALLOW_LOOPBACK: 'true',
    RATE_LIMIT_PER_MINUTE: '1000000',
    RATE_LIMIT_TOKEN_PER_MINUTE: '100000',
    ...overrides,
  };
}

export function runtimeFor(entrypoint: Entrypoint, vars: TestVars): Runtime {
  const env: Env = loadEnv(entrypoint, vars);
  return { env, logger: createLogger(entrypoint, env.LOG_LEVEL), registry: createRegistry(entrypoint) };
}
