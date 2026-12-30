import 'reflect-metadata';
import type { INestApplicationContext } from '@nestjs/common';
import type { Registry } from 'prom-client';
import { EnvError, loadEnv, type Entrypoint, type Env } from '../config/env.js';
import { errorMessage } from '../shared/async.js';
import { createLogger, type Logger } from '../shared/logger.js';
import { createRegistry } from '../modules/observability/metrics.js';
import { startTracing } from '../shared/tracing.js';
import { OpsServer, type ReadinessCheck } from '../modules/observability/ops-server.js';

export type Runtime = { env: Env; logger: Logger; registry: Registry };
export type Started = { app: INestApplicationContext; checks: ReadinessCheck[] };

/** Ciclo de vida comum aos quatro processos: env, porta operacional, sinais e encerramento com prazo. */
export async function runEntrypoint(name: Entrypoint, start: (runtime: Runtime) => Promise<Started>): Promise<void> {
  let env: Env;
  try {
    env = loadEnv(name);
  } catch (err) {
    process.stderr.write(`${err instanceof EnvError ? err.message : errorMessage(err)}\n`);
    process.exit(1);
  }
  const logger = createLogger(name, env.LOG_LEVEL);
  const registry = createRegistry(name);
  const tracing = startTracing({ service: name, endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT, ratio: env.TRACE_SAMPLE_RATIO });

  let started: Started;
  let ops: OpsServer;
  try {
    started = await start({ env, logger, registry });
    ops = new OpsServer(env.OPS_PORT, registry, started.checks);
    await ops.listen();
  } catch (err) {
    logger.fatal({ err }, 'falha ao iniciar');
    process.exit(1);
  }
  logger.info('processo iniciado');

  let stopping = false;
  const stop = (reason: string, exitCode: number) => {
    if (stopping) return;
    stopping = true;
    logger.info({ reason }, 'encerrando');
    const deadline = setTimeout(() => {
      logger.error('prazo de encerramento esgotado');
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    started.app
      .close()
      .then(() => ops.close())
      // Coletor fora do ar nao pode transformar um encerramento limpo em erro.
      .then(() => tracing.shutdown().catch((err: unknown) => logger.warn({ err }, 'ultimos traces nao enviados')))
      .then(() => {
        clearTimeout(deadline);
        logger.info('encerrado');
        logger.flush(() => process.exit(exitCode));
      })
      .catch((err: unknown) => {
        logger.fatal({ err }, 'erro ao encerrar');
        process.exit(1);
      });
  };
  process.once('SIGTERM', () => stop('SIGTERM', 0));
  process.once('SIGINT', () => stop('SIGINT', 0));
  // Estado desconhecido: encerra e deixa o orquestrador subir de novo. Lease e outbox garantem a retomada.
  process.once('uncaughtException', (err) => {
    logger.fatal({ err }, 'excecao nao tratada');
    stop('uncaughtException', 1);
  });
  process.once('unhandledRejection', (err) => {
    logger.fatal({ err }, 'rejeicao nao tratada');
    stop('unhandledRejection', 1);
  });
}
