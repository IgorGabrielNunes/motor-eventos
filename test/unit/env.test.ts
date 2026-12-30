import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';

const base = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@db:5432/motor',
  REDIS_URL: 'redis://r:6379',
  RABBITMQ_URL: 'amqp://motor_worker:x@mq:5672/motor',
};

const api = { ...base, JWT_PRIVATE_JWKS: 'x', JWT_ISSUER: 'http://motor', SECRET_PEPPER: 'p'.repeat(32), ENCRYPTION_KEYS: 'k:x' };
const worker = { ...base, ENCRYPTION_KEYS: 'k:x' };

describe('env', () => {
  it('aceita configuracao valida', () => {
    expect(loadEnv('worker', worker).PORT).toBe(3000);
  });

  it('recusa variavel ausente sem vazar valores recebidos', () => {
    const run = () => loadEnv('api', { ...api, DATABASE_URL: 'segredo-super-secreto' });
    expect(run).toThrow(/DATABASE_URL/);
    expect(run).not.toThrow(/segredo-super-secreto/);
  });

  it('API sobe sem RabbitMQ; os demais nao', () => {
    const { RABBITMQ_URL: _, ...semBroker } = api;
    expect(() => loadEnv('api', semBroker)).not.toThrow();
    expect(() => loadEnv('relay', semBroker)).toThrow(/RABBITMQ_URL/);
  });

  it('exige TLS em producao', () => {
    expect(() => loadEnv('worker', { ...base, NODE_ENV: 'production' })).toThrow(/sslmode[\s\S]*rediss[\s\S]*amqps/);
  });

  it('recusa a excecao de loopback em producao', () => {
    expect(() => loadEnv('worker', { ...worker, NODE_ENV: 'production', EGRESS_ALLOW_LOOPBACK: 'true' })).toThrow(/EGRESS_ALLOW_LOOPBACK/);
  });

  it('recusa usuario guest', () => {
    expect(() => loadEnv('worker', { ...base, RABBITMQ_URL: 'amqp://guest:guest@mq' })).toThrow(/guest/);
  });

  it('le segredo de arquivo com sufixo _FILE', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'env-')), 'db');
    writeFileSync(file, 'postgresql://u:arquivo@db/motor\n');
    const { DATABASE_URL: _, ...rest } = api;
    expect(loadEnv('api', { ...rest, DATABASE_URL_FILE: file }).DATABASE_URL).toBe('postgresql://u:arquivo@db/motor');
  });
});
