import { readFileSync } from 'node:fs';
import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const csv = z.string().transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  HOST: z.string().default('0.0.0.0'),
  PORT: int(0, 65535).default(3000),
  /** Porta interna de /metrics e /health. Nunca publicar fora da rede. */
  OPS_PORT: int(0, 65535).default(9464),
  SHUTDOWN_TIMEOUT_MS: int(1000, 600_000).default(25_000),

  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//),
  DATABASE_POOL_MAX: int(1, 200).default(10),
  REDIS_URL: z.string().regex(/^rediss?:\/\//),
  RABBITMQ_URL: z.string().regex(/^amqps?:\/\//).optional(),

  /** Base64 do JWKS privado. A primeira chave assina; todas sao publicadas. */
  JWT_PRIVATE_JWKS: z.string().min(1).optional(),
  JWT_ISSUER: z.url().optional(),
  JWT_AUDIENCE: z.string().min(1).default('motor-eventos'),
  JWT_TTL_SECONDS: int(60, 3600).default(600),
  /** IdPs externos aceitos alem do emissor local. JSON: [{issuer,audience,jwksUri,algorithms,clientClaim}]. */
  AUTH_EXTERNAL_ISSUERS: z.string().optional(),
  SECRET_PEPPER: z.string().min(32).optional(),
  /** keyId:base64(32 bytes), separadas por virgula. A primeira cifra; todas decifram. */
  ENCRYPTION_KEYS: z.string().min(1).optional(),
  /** Validade do secret antigo apos rotacao. */
  SECRET_ROTATION_OVERLAP_HOURS: int(0, 720).default(24),
  /** Tempo maximo para o bloqueio de um cliente valer com token ainda valido. */
  CLIENT_CACHE_TTL_MS: int(0, 30_000).default(10_000),
  /** CIDRs dos proxies reversos confiaveis; sem isso o IP do limite de /oauth/token e o do proxy. */
  TRUST_PROXY: csv.default([]),
  RATE_LIMIT_PER_MINUTE: int(1, 10_000_000).default(6_000),
  RATE_LIMIT_TOKEN_PER_MINUTE: int(1, 1_000_000).default(30),

  OUTBOX_BATCH_SIZE: int(1, 1_000).default(200),
  /** Precisa superar com folga o tempo de publicar um lote. */
  OUTBOX_LEASE_MS: int(1_000, 600_000).default(30_000),
  OUTBOX_PUBLISH_TIMEOUT_MS: int(100, 60_000).default(10_000),
  OUTBOX_POLL_MS: int(5, 10_000).default(100),
  TOPOLOGY_SYNC_MS: int(50, 60_000).default(2_000),

  WORKER_SYNC_MS: int(50, 30_000).default(1_000),
  /** Folga do lease sobre o timeout HTTP do destino, para gravar o resultado. */
  WORKER_LEASE_MARGIN_MS: int(100, 300_000).default(10_000),
  CIRCUIT_FAILURE_THRESHOLD: int(1, 1_000).default(10),
  CIRCUIT_COOLDOWN_MS: int(50, 3_600_000).default(30_000),
  CIRCUIT_MAX_COOLDOWN_MS: int(50, 3_600_000).default(300_000),

  /** Ciclo que admite jobs, libera lotes e procura execucoes perdidas. */
  JOB_SYNC_MS: int(50, 30_000).default(500),
  /** Menor que o de entregas: um job tem poucos lotes em voo, e cada falha repete trabalho pesado no ERP. */
  JOB_CIRCUIT_FAILURE_THRESHOLD: int(1, 1_000).default(3),
  /** Handlers LOCAL simultaneos, somando todas as replicas. */
  JOB_LOCAL_CONCURRENCY: int(1, 64).default(2),
  JOB_LOCAL_LEASE_MS: int(500, 600_000).default(30_000),
  /** Payload de mensagem concluida e removido depois disso; metadados ficam. */
  RETENTION_PAYLOAD_DAYS: int(1, 3_650).default(30),
  /** Itens ja publicados do outbox: servem so para diagnostico. */
  RETENTION_OUTBOX_DAYS: int(1, 365).default(7),

  /** Coletor OTLP/HTTP, sem `/v1/traces`. Vazio: nada e exportado. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  /** Fracao dos traces iniciados aqui que e gravada; trace iniciado pelo cliente segue a decisao dele. */
  TRACE_SAMPLE_RATIO: z.coerce.number().min(0).max(1).default(1),

  EGRESS_ALLOWED_HOSTS: csv.default([]),
  EGRESS_ALLOWED_CIDRS: csv.default([]),
  /** Somente para testes locais; recusado em producao. */
  EGRESS_ALLOW_LOOPBACK: bool.default(false),
});

export type Env = z.infer<typeof envSchema>;
type Key = keyof Env;
const REQUIRED: Record<Entrypoint, Key[]> = {
  api: ['JWT_PRIVATE_JWKS', 'JWT_ISSUER', 'SECRET_PEPPER', 'ENCRYPTION_KEYS'],
  relay: ['RABBITMQ_URL'],
  worker: ['RABBITMQ_URL', 'ENCRYPTION_KEYS'],
  'job-worker': ['RABBITMQ_URL', 'ENCRYPTION_KEYS'],
  cli: ['SECRET_PEPPER', 'ENCRYPTION_KEYS'],
};

export type Entrypoint = 'api' | 'relay' | 'worker' | 'job-worker' | 'cli';

/** `NOME_FILE=/run/secrets/x` equivale a `NOME=<conteudo>`: permite Docker/K8s secrets sem expor o valor na env. */
function resolveFileVars(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value === '') continue;
    if (key.endsWith('_FILE') && key.slice(0, -5) in envSchema.shape) {
      out[key.slice(0, -5)] = readFileSync(value, 'utf8').trim();
    } else {
      out[key] ??= value;
    }
  }
  return out;
}

function productionProblems(env: Env): string[] {
  const problems: string[] = [];
  const sslmode = new URL(env.DATABASE_URL).searchParams.get('sslmode');
  if (!['require', 'verify-ca', 'verify-full'].includes(sslmode ?? '')) problems.push('DATABASE_URL: exige sslmode=require ou superior');
  if (!env.REDIS_URL.startsWith('rediss://')) problems.push('REDIS_URL: exige rediss://');
  if (env.RABBITMQ_URL && !env.RABBITMQ_URL.startsWith('amqps://')) problems.push('RABBITMQ_URL: exige amqps://');
  if (env.EGRESS_ALLOW_LOOPBACK) problems.push('EGRESS_ALLOW_LOOPBACK: proibido em producao');
  return problems;
}

export class EnvError extends Error {}

export function loadEnv(entrypoint: Entrypoint, source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(resolveFileVars(source));
  if (!parsed.success) {
    // Somente nome e motivo: o valor recebido pode ser um segredo.
    throw new EnvError(`Configuracao invalida:\n${parsed.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  const env = parsed.data;
  const problems = env.NODE_ENV === 'production' ? productionProblems(env) : [];
  for (const key of REQUIRED[entrypoint]) if (env[key] === undefined) problems.push(`${key}: obrigatoria em ${entrypoint}`);
  if (env.OUTBOX_LEASE_MS <= env.OUTBOX_PUBLISH_TIMEOUT_MS) problems.push('OUTBOX_LEASE_MS: precisa ser maior que OUTBOX_PUBLISH_TIMEOUT_MS');
  if (env.RABBITMQ_URL && new URL(env.RABBITMQ_URL).username === 'guest') problems.push('RABBITMQ_URL: usuario guest nao e permitido');
  if (problems.length) throw new EnvError(`Configuracao invalida:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  return env;
}

/** Le variavel que loadEnv ja garantiu para o processo atual. */
export function need<K extends Key>(env: Env, key: K): NonNullable<Env[K]> {
  const value = env[key];
  if (value === undefined || value === null) throw new EnvError(`${key}: obrigatoria`);
  return value;
}
