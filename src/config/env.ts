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
});

export type Env = z.infer<typeof envSchema>;
export type Entrypoint = 'api' | 'relay' | 'worker' | 'job-worker';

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
  if (entrypoint !== 'api' && !env.RABBITMQ_URL) problems.push(`RABBITMQ_URL: obrigatoria em ${entrypoint}`);
  if (env.RABBITMQ_URL && new URL(env.RABBITMQ_URL).username === 'guest') problems.push('RABBITMQ_URL: usuario guest nao e permitido');
  if (problems.length) throw new EnvError(`Configuracao invalida:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  return env;
}

export { bool, csv, int };
