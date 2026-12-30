import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Received = { path: string; headers: IncomingHttpHeaders; body: string; event: { id: string; partitionkey?: string; data: Record<string, unknown> }; at: number; webhookId: string; sequence: number };
export type Reply = { status: number; delayMs?: number; headers?: Record<string, string>; body?: string };

/** Verificacao independente da implementacao do motor, como um destino real faria. */
export function hasValidSignature(secret: string, headers: IncomingHttpHeaders, body: string): boolean {
  const expected = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${String(headers['webhook-id'])}.${String(headers['webhook-timestamp'])}.${body}`).digest();
  return String(headers['webhook-signature']).split(' ').some((s) => {
    const given = Buffer.from(s.replace(/^v1,/, ''), 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

export async function startDestination(reply: (request: Received) => Reply | Promise<Reply> = () => ({ status: 200 })) {
  const received: Received[] = [];
  let active = 0;
  const state = { reply, maxActive: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    active += 1;
    state.maxActive = Math.max(state.maxActive, active);
    res.on('close', () => (active -= 1));
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const request: Received = { path: req.url!, headers: req.headers, body, event: JSON.parse(body), at: Date.now(), webhookId: String(req.headers['webhook-id']), sequence: Number(req.headers['x-motor-sequence']) };
      received.push(request);
      void Promise.resolve(state.reply(request)).then((r) => setTimeout(() => res.writeHead(r.status, r.headers).end(r.body ?? ''), r.delayMs ?? 0));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    state,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
