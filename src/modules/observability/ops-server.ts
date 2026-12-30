import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Registry } from 'prom-client';
import { errorMessage, withTimeout } from '../../shared/async.js';

export type ReadinessCheck = { name: string; check: () => Promise<unknown> };

export async function runChecks(checks: ReadinessCheck[]): Promise<{ ok: boolean; checks: Record<string, string> }> {
  const entries = await Promise.all(
    checks.map(async ({ name, check }) => {
      try {
        await withTimeout(check(), 2_000, 'timeout');
        return [name, 'ok'] as const;
      } catch (err) {
        return [name, errorMessage(err)] as const;
      }
    }),
  );
  return { ok: entries.every(([, status]) => status === 'ok'), checks: Object.fromEntries(entries) };
}

/** Porta operacional separada: metricas nunca saem pela porta publica da API. */
export class OpsServer {
  private server: Server | undefined;

  constructor(
    private readonly port: number,
    private readonly registry: Registry,
    private readonly checks: ReadinessCheck[],
  ) {}

  async listen(): Promise<number> {
    this.server = createServer((req, res) => {
      void this.handle(req.url ?? '/').then(({ status, type, body }) => {
        res.writeHead(status, { 'content-type': type }).end(body);
      });
    });
    await new Promise<void>((resolve, reject) => this.server!.once('error', reject).listen(this.port, resolve));
    return (this.server.address() as AddressInfo).port;
  }

  private async handle(url: string): Promise<{ status: number; type: string; body: string }> {
    const json = (status: number, body: unknown) => ({ status, type: 'application/json', body: JSON.stringify(body) });
    try {
      if (url === '/health/live') return json(200, { status: 'ok' });
      if (url === '/health/ready') {
        const result = await runChecks(this.checks);
        return json(result.ok ? 200 : 503, result);
      }
      if (url === '/metrics') return { status: 200, type: this.registry.contentType, body: await this.registry.metrics() };
      return json(404, { status: 'not_found' });
    } catch (err) {
      return json(500, { error: errorMessage(err) });
    }
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server!.close(resolve));
  }
}
