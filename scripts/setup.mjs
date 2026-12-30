#!/usr/bin/env node
// Gera .env e definitions do RabbitMQ com segredos aleatorios para uso LOCAL. So usa modulos do Node.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDefinitions } from '../infra/rabbitmq/definitions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');
if (existsSync(envPath) && !process.argv.includes('--force')) {
  console.error('.env ja existe. Use --force para gerar tudo de novo (invalida clientes, destinos e volumes atuais).');
  process.exit(1);
}

const secret = (bytes = 24) => randomBytes(bytes).toString('base64url');

export function signingJwks() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  // kid = thumbprint RFC 7638, para ser estavel e derivavel da chave.
  const kid = createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
  return Buffer.from(JSON.stringify({ keys: [{ ...jwk, kid, alg: 'ES256', use: 'sig' }] })).toString('base64');
}

const passwords = { admin: secret(), relay: secret(), worker: secret(), jobWorker: secret() };
const values = {
  POSTGRES_PASSWORD: secret(),
  REDIS_PASSWORD: secret(),
  RABBITMQ_ADMIN_PASSWORD: passwords.admin,
  RABBITMQ_RELAY_PASSWORD: passwords.relay,
  RABBITMQ_WORKER_PASSWORD: passwords.worker,
  RABBITMQ_JOB_WORKER_PASSWORD: passwords.jobWorker,
  JWT_PRIVATE_JWKS: signingJwks(),
  SECRET_PEPPER: secret(32),
  ENCRYPTION_KEYS: `local1:${randomBytes(32).toString('base64')}`,
  SEED_CLIENT_SECRET: secret(32),
  SEED_EXECUTOR_CLIENT_SECRET: secret(32),
  SEED_DESTINATION_SECRET: `whsec_${randomBytes(32).toString('base64')}`,
  SEED_EXECUTOR_SECRET: `whsec_${randomBytes(32).toString('base64')}`,
  GRAFANA_ADMIN_PASSWORD: secret(),
};

const template = readFileSync(join(root, '.env.example'), 'utf8');
const env = template.replace(/^([A-Z_]+)=$/gm, (line, key) => (key in values ? `${key}=${values[key]}` : line));
const missing = Object.keys(values).filter((k) => !new RegExp(`^${k}=.+$`, 'm').test(env));
if (missing.length) throw new Error(`.env.example sem as chaves: ${missing.join(', ')}`);

writeFileSync(envPath, env, { mode: 0o600 });
// O container roda como usuario rabbitmq e precisa ler o arquivo; ele contem apenas hashes.
writeFileSync(join(root, 'infra/rabbitmq/definitions.json'), JSON.stringify(buildDefinitions({ passwords }), null, 2), { mode: 0o644 });
console.log('Gerados: .env e infra/rabbitmq/definitions.json');
