import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';

const TYPES: Readonly<Record<string, string>> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.woff2': 'font/woff2' };

/** O painel guarda a credencial em memoria: script de fora ou inline nunca pode rodar na pagina. */
const SECURITY = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

/** Poucos arquivos, lidos uma vez e com uma rota fixa para cada: nenhum caminho vindo da requisicao chega ao disco. */
export function servePanel(fastify: FastifyInstance, dir: string): void {
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    const type = TYPES[extname(file)];
    if (!type) continue;
    const body = readFileSync(join(dir, file));
    const path = file.split(sep).join('/');
    // O Vite poe hash no nome de tudo em assets/.
    const cache = path.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    const url = path === 'index.html' ? '/painel/' : `/painel/${path}`;
    fastify.get(url, (_request, reply) => reply.headers({ ...SECURITY, 'content-type': type, 'cache-control': cache }).send(body));
  }
  fastify.get('/painel', (_request, reply) => reply.redirect('/painel/', 308));
}
