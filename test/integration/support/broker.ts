import { randomBytes } from 'node:crypto';
import { inject } from 'vitest';
import { buildDefinitions } from '../../../infra/rabbitmq/definitions.mjs';
import { PASSWORDS } from './passwords.js';

type Retry = { deliveryLimit?: number; retryMinMs?: number; retryMaxMs?: number };

export async function management<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${inject('rabbit').managementUrl}/api${path}`, {
    method,
    headers: { authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Vhost isolado com os MESMOS usuarios, permissoes e policies de producao; so os tempos de retry mudam. */
export async function createVhost(retry: { deliveries?: Retry; jobs?: Retry } = {}) {
  const vhost = `t_${randomBytes(6).toString('hex')}`;
  const fast = { retryMinMs: 200, retryMaxMs: 1_000 };
  // Usuarios sao globais no broker e ja existem (containers.ts); criar em paralelo falha com user_already_exists.
  const { users: _, ...definitions } = buildDefinitions({ vhost, passwords: PASSWORDS, deliveries: { ...fast, ...retry.deliveries }, jobs: { ...fast, ...retry.jobs } });
  await management('POST', '/definitions', definitions);
  const { host, port } = inject('rabbit');
  const url = (user: keyof typeof PASSWORDS, name: string) => `amqp://${name}:${PASSWORDS[user]}@${host}:${port}/${vhost}`;
  return { vhost, relay: url('relay', 'motor_relay'), worker: url('worker', 'motor_worker'), jobWorker: url('jobWorker', 'motor_job_worker'), admin: url('admin', 'motor_admin') };
}
