import { context, isSpanContextValid, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Span } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { AlwaysOffSampler, BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler, TracerProvider, type SpanProcessor } from '@opentelemetry/sdk-trace';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errorMessage } from './async.js';

export { SpanKind };
const tracer = () => trace.getTracer('motor-eventos');

export type TracingOptions = { service: string; endpoint?: string | undefined; ratio: number; processors?: SpanProcessor[] };

/**
 * Instrumentacao manual: os pacotes automaticos nao cobrem o rabbitmq-client, e sao eles que ligariam os processos.
 * Sem coletor configurado nada e gravado, mas os ids existem: log e destinos continuam correlacionaveis.
 */
export function startTracing({ service, endpoint, ratio, processors }: TracingOptions): { shutdown: () => Promise<void> } {
  const exporting = processors ?? (endpoint ? [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${endpoint.replace(/\/+$/, '')}/v1/traces` }) })] : []);
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': `motor-${service}`, 'service.namespace': 'motor-eventos' }),
    sampler: exporting.length ? new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }) : new AlwaysOffSampler(),
    spanProcessors: exporting,
  });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  return { shutdown: () => provider.shutdown() };
}

const formatTraceparent = (span: Span): string | null => {
  const c = span.spanContext();
  return isSpanContextValid(c) ? `00-${c.traceId}-${c.spanId}-${c.traceFlags.toString(16).padStart(2, '0')}` : null;
};

/** W3C traceparent do span ativo; persistido para que o trace atravesse o outbox e a fila. */
export function currentTraceparent(): string | null {
  const span = trace.getActiveSpan();
  return span ? formatTraceparent(span) : null;
}

export function contextFrom(traceparent: string | null | undefined): Context {
  const match = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})/.exec(traceparent ?? '');
  const parent = match && { traceId: match[1]!, spanId: match[2]!, traceFlags: parseInt(match[3]!, 16) & 1, isRemote: true };
  return parent && isSpanContextValid(parent) ? trace.setSpanContext(ROOT_CONTEXT, parent) : ROOT_CONTEXT;
}

type SpanOptions = { kind?: SpanKind; parent?: string | null; attributes?: Attributes };

/** `parent` ausente = filho do span ativo; string ou null = continua (ou inicia) o trace vindo de fora do processo. */
export async function inSpan<T>(name: string, options: SpanOptions, fn: (span: Span) => Promise<T>): Promise<T> {
  const parent = options.parent === undefined ? context.active() : contextFrom(options.parent);
  const span = tracer().startSpan(name, { kind: options.kind ?? SpanKind.INTERNAL, ...(options.attributes ? { attributes: options.attributes } : {}) }, parent);
  try {
    return await context.with(trace.setSpan(parent, span), () => fn(span));
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage(err) });
    throw err;
  } finally {
    span.end();
  }
}

export const markFailed = (span: Span, message: string | undefined): void => void span.setStatus({ code: SpanStatusCode.ERROR, ...(message ? { message } : {}) });

const spans = new WeakMap<FastifyRequest, { span: Span; context: Context }>();

/** Um span por requisicao, continuando o traceparent do cliente se vier. */
export function traceRequests(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', (request, _reply, done) => {
    if (!request.url.startsWith('/health')) {
      const parent = contextFrom(request.headers['traceparent'] as string | undefined);
      const route = request.routeOptions.url ?? 'desconhecida';
      const span = tracer().startSpan(`${request.method} ${route}`, { kind: SpanKind.SERVER, attributes: { 'http.request.method': request.method, 'http.route': route } }, parent);
      spans.set(request, { span, context: trace.setSpan(parent, span) });
    }
    done();
  });
  // Ativa so depois do corpo lido: os eventos do socket nao carregam o contexto assincrono da requisicao.
  fastify.addHook('preValidation', (request, _reply, done) => {
    const entry = spans.get(request);
    if (entry) context.with(entry.context, done);
    else done();
  });
  fastify.addHook('onResponse', (request, reply, done) => {
    const span = spans.get(request)?.span;
    span?.setAttribute('http.response.status_code', reply.statusCode);
    if (span && reply.statusCode >= 500) markFailed(span, undefined);
    span?.end();
    done();
  });
}
