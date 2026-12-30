import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { buildDefinitions } from '../../../infra/rabbitmq/definitions.mjs';
import { PASSWORDS } from './passwords.js';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
    redisUrl: string;
    rabbit: { host: string; port: number; managementUrl: string };
  }
}

export const TEMPLATE_DB = 'motor_template';

/** Sobe os servicos reais uma vez. O isolamento entre arquivos vem de um banco clonado do template. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const [postgres, redis, rabbit] = await Promise.all([
    new GenericContainer('postgres:18.7-alpine')
      .withEnvironment({ POSTGRES_USER: 'motor', POSTGRES_PASSWORD: 'motor', POSTGRES_DB: 'postgres' })
      .withCommand(['postgres', '-c', 'fsync=off', '-c', 'max_connections=400'])
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2))
      .start(),
    new GenericContainer('redis:8.12.2-alpine').withExposedPorts(6379).withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/)).start(),
    new GenericContainer('rabbitmq:4.4.2-management-alpine')
      .withEnvironment({ RABBITMQ_DEFAULT_USER: 'admin', RABBITMQ_DEFAULT_PASS: 'admin' })
      .withExposedPorts(5672, 15672)
      .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
      .start(),
  ]);
  const containers: StartedTestContainer[] = [postgres, redis, rabbit];

  const base = `postgresql://motor:motor@${postgres.getHost()}:${postgres.getMappedPort(5432)}`;
  const admin = new pg.Client(`${base}/postgres`);
  await admin.connect();
  await admin.query(`CREATE DATABASE ${TEMPLATE_DB}`);
  await admin.end();
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: `${base}/${TEMPLATE_DB}` }, stdio: 'pipe' });

  project.provide('postgresUrl', base);
  project.provide('redisUrl', `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`);
  const managementUrl = `http://${rabbit.getHost()}:${rabbit.getMappedPort(15672)}`;
  const users = await fetch(`${managementUrl}/api/definitions`, {
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}`, 'content-type': 'application/json' },
    body: JSON.stringify({ users: buildDefinitions({ passwords: PASSWORDS }).users }),
  });
  if (!users.ok) throw new Error(`usuarios do RabbitMQ: ${users.status} ${await users.text()}`);
  project.provide('rabbit', { host: rabbit.getHost(), port: rabbit.getMappedPort(5672), managementUrl });
  return async () => {
    await Promise.all(containers.map((c) => c.stop()));
  };
}
