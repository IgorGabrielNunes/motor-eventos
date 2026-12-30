import { isSpanContextValid, trace } from '@opentelemetry/api';

/** W3C traceparent do span ativo; persistido para que o trace atravesse o outbox e a fila. */
export function currentTraceparent(): string | null {
  const context = trace.getActiveSpan()?.spanContext();
  if (!context || !isSpanContextValid(context)) return null;
  return `00-${context.traceId}-${context.spanId}-${context.traceFlags.toString(16).padStart(2, '0')}`;
}
