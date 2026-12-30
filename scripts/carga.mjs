#!/usr/bin/env node
// Mede ingestao (k6) e entrega ponta a ponta (Postgres), antes, durante e depois de um job pesado.
// Uso: RATE_LIMIT_PER_MINUTE=1000000 docker compose up -d --build && node scripts/carga.mjs [eventos/s] [segundos]
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const [rate = '200', seconds = '20'] = process.argv.slice(2);
const env = Object.fromEntries(readFileSync('.env', 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const API = `http://127.0.0.1:${env.API_PORT ?? 3000}`;
const CLIENT = { client_id: '00000000-0000-7000-8000-0000000000a1', client_secret: env.SEED_CLIENT_SECRET };

const sql = (query) => execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'motor', '-d', 'motor', '-At', '-F', '|', '-c', query], { encoding: 'utf8' }).trim();
const call = async (path, body, headers = {}) => {
  const r = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
};

function publish(round) {
  const vars = { API_URL: 'http://api:3000', TAXA: rate, SEGUNDOS: seconds, RODADA: round, CLIENT_ID: CLIENT.client_id };
  // O secret vai pelo ambiente, nunca na linha de comando.
  const args = ['run', '--rm', '-i', '--network', 'motor-eventos_interna', '-v', `${process.cwd()}/scripts:/scripts:ro`, '-e', 'CLIENT_SECRET', ...Object.entries(vars).flatMap(([k, v]) => ['-e', `${k}=${v}`]), 'grafana/k6:2.4.0', 'run', '--quiet', '--summary-mode=compact', '/scripts/carga.k6.js'];
  const r = spawnSync('docker', args, { encoding: 'utf8', env: { ...process.env, CLIENT_SECRET: CLIENT.client_secret } });
  const lines = r.stdout.split('\n').filter((l) => /http_req_duration|http_reqs|checks_succeeded|dropped_iterations|aceito/.test(l));
  console.log(lines.map((l) => l.trim()).join('\n'));
  if (r.status !== 0) throw new Error(`k6 terminou com ${r.status}\n${r.stdout}\n${r.stderr}`);
}

async function round(name) {
  const id = `${name.replaceAll(/[^a-z]+/g, '-')}-${Date.now()}`; // entra na Idempotency-Key, que nao aceita espaco
  publish(id);
  const where = `m.partition_key LIKE '${id}/%'`;
  for (let i = 0; Number(sql(`SELECT count(*) FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE ${where} AND d.status <> 'DELIVERED'`)) > 0; i++) {
    if (i > 60) throw new Error('entregas nao terminaram em 60 s');
    await sleep(1_000);
  }
  const [total, p50, p95, p99, max, perSecond] = sql(
    `SELECT count(*), ${[0.5, 0.95, 0.99].map((q) => `round(1000 * percentile_cont(${q}) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM d.completed_at - d.created_at))::numeric)`)}, round(1000 * max(EXTRACT(EPOCH FROM d.completed_at - d.created_at))), round(count(*) / EXTRACT(EPOCH FROM max(d.completed_at) - min(d.created_at))) FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE ${where}`,
  ).split('|');
  return { rodada: name, entregues: Number(total), 'entregas/s': Number(perSecond), 'p50 ms': Number(p50), 'p95 ms': Number(p95), 'p99 ms': Number(p99), 'max ms': Number(max) };
}

const { access_token } = await call('/oauth/token', { grant_type: 'client_credentials', ...CLIENT });
const auth = { authorization: `Bearer ${access_token}` };
console.log(`Maquina: ${cpus().length} CPUs (${cpus()[0].model}), ${Math.round(totalmem() / 2 ** 30)} GB. Alvo: ${rate} eventos/s por ${seconds} s, 1.000 chaves.`);

await round('aquecimento');
const results = [await round('sem job (antes)')];
const job = await call('/v1/jobs', { definition: 'listapreco.recalculo', params: { lista: 'carga', reajuste: 5 } }, { ...auth, 'idempotency-key': `carga-${Date.now()}` });
const during = await round('com job');
const view = await (await fetch(API + job.url, { headers: auth })).json();
results.push({ ...during, 'lotes do job': `${view.chunks.done}/${view.chunks.total}` });
if (view.status !== 'RUNNING') console.log(`Atencao: o job terminou (${view.status}) antes da rodada; aumente LOTE_MS para comparar a rodada inteira.`);
await fetch(`${API}${job.url}/cancel`, { method: 'POST', headers: auth });
// Repetir sem job no fim separa o efeito do job do efeito de aquecimento.
results.push(await round('sem job (depois)'));
console.table(results);
