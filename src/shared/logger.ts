import { AsyncLocalStorage } from 'node:async_hooks';
import { trace } from '@opentelemetry/api';
import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger } from 'pino';

/** Campos de correlacao (messageId, deliveryId, jobId) herdados por tudo que rodar dentro do escopo. */
const scope = new AsyncLocalStorage<Record<string, string>>();
export const withLogContext = <T>(fields: Record<string, string>, fn: () => T): T => scope.run({ ...scope.getStore(), ...fields }, fn);

const SENSITIVE = ['authorization', 'Authorization', 'password', 'secret', 'client_secret', 'token', 'access_token', 'attemptToken', 'data', 'payload', 'body', 'headers', 'params'];

export function createLogger(service: string, level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      // Segunda barreira: a primeira e nao passar payload nem segredo ao logger.
      redact: { paths: SENSITIVE.flatMap((k) => [k, `*.${k}`, `*.*.${k}`]), censor: '[REMOVIDO]' },
      serializers: { err: serializeError, error: serializeError },
      mixin: () => {
        const span = trace.getActiveSpan()?.spanContext();
        return { ...scope.getStore(), ...(span ? { traceId: span.traceId, spanId: span.spanId } : {}) };
      },
    },
    destination ?? pino.destination({ sync: false }),
  );
}

/** Erros de driver carregam query, parametros e headers como propriedades; so passam os campos conhecidos. */
export function serializeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { message: String(err) };
  const code = (err as { code?: unknown }).code;
  return {
    type: err.name,
    message: err.message,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    stack: err.stack,
    ...(err.cause instanceof Error ? { cause: serializeError(err.cause) } : {}),
  };
}
