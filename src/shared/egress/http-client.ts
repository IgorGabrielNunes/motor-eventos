import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, buildConnector } from 'undici';
import { currentTraceparent, inSpan, markFailed, SpanKind } from '../tracing.js';
import type { EgressPolicy } from './policy.js';

export class EgressBlockedError extends Error {
  readonly code = 'EGRESS_BLOCKED';
}

export type HttpRequest = { url: string; headers: Record<string, string>; body: string; timeoutMs: number; maxResponseBytes: number };
export type HttpResponse = { status: number; body: string; truncated: boolean };

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * Saida HTTP com protecao contra SSRF. O IP e validado dentro do `lookup` da propria conexao: o endereco
 * conferido e o endereco usado, entao DNS que muda a resposta entre a checagem e o uso nao passa.
 * Redirects nunca sao seguidos; quem chama recebe o 3xx.
 */
export class SecureHttpClient {
  private readonly agent: Agent;

  constructor(private readonly policy: EgressPolicy) {
    const connector = buildConnector({ timeout: 5_000, lookup: this.guardedLookup });
    this.agent = new Agent({
      // Para IP literal o Node nao chama lookup, entao a checagem acontece aqui.
      connect: (options, callback) => {
        const host = options.hostname.replace(/^\[|\]$/g, '');
        if (isIP(host) && !policy.isIpAllowed(host)) return callback(new EgressBlockedError(`IP ${host} fora da allowlist`), null);
        return connector(options, callback);
      },
      keepAliveTimeout: 4_000,
      connections: 256,
    });
  }

  private readonly guardedLookup = (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const denied = addresses.find((a) => !this.policy.isIpAllowed(a.address));
      if (denied) return callback(new EgressBlockedError(`${hostname} resolveu para ${denied.address}, fora da allowlist`), []);
      if (options.all) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };

  async post(request: HttpRequest): Promise<HttpResponse> {
    const problem = this.policy.urlProblem(request.url);
    if (problem) throw new EgressBlockedError(problem);
    const url = new URL(request.url);
    // Sem query string: pode carregar credencial.
    return inSpan('POST', { kind: SpanKind.CLIENT, attributes: { 'http.request.method': 'POST', 'server.address': url.hostname, 'url.path': url.pathname } }, async (span) => {
      const response = await this.send(url, request);
      span.setAttribute('http.response.status_code', response.status);
      if (response.status >= 300) markFailed(span, undefined);
      return response;
    });
  }

  private async send(url: URL, request: HttpRequest): Promise<HttpResponse> {
    const traceparent = currentTraceparent();
    const response = await this.agent.request({
      origin: url.origin,
      path: url.pathname + url.search,
      method: 'POST',
      headers: { 'user-agent': 'motor-eventos', ...request.headers, ...(traceparent ? { traceparent } : {}) },
      body: request.body,
      // Prazo total: um destino que goteja bytes nao pode segurar o worker alem do timeout.
      signal: AbortSignal.timeout(request.timeoutMs),
      headersTimeout: request.timeoutMs,
      bodyTimeout: request.timeoutMs,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    try {
      for await (const chunk of response.body as AsyncIterable<Buffer>) {
        chunks.push(chunk);
        size += chunk.length;
        if (size > request.maxResponseBytes) {
          truncated = true;
          break; // encerra o stream e descarta a conexao
        }
      }
    } catch (err) {
      // O status ja chegou e e ele que decide o resultado; corpo incompleto so afeta quem precisa dele.
      truncated = true;
      if (size === 0 && response.statusCode < 200) throw err;
    }
    return { status: response.statusCode, body: Buffer.concat(chunks).subarray(0, request.maxResponseBytes).toString('utf8'), truncated };
  }

  async close(): Promise<void> {
    await this.agent.destroy();
  }
}
