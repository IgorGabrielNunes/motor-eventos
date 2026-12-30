// Carga de ingestao com taxa fixa. Rode por scripts/carga.mjs, que tambem mede a entrega.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';

const API = __ENV.API_URL;
export const options = {
  scenarios: { ingestao: { executor: 'constant-arrival-rate', rate: Number(__ENV.TAXA), timeUnit: '1s', duration: `${__ENV.SEGUNDOS}s`, preAllocatedVUs: 50, maxVUs: 400 } },
  thresholds: { checks: ['rate>0.999'], http_req_failed: ['rate<0.001'] },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const r = http.post(`${API}/oauth/token`, JSON.stringify({ grant_type: 'client_credentials', client_id: __ENV.CLIENT_ID, client_secret: __ENV.CLIENT_SECRET }), { headers: { 'content-type': 'application/json' } });
  if (r.status !== 200) throw new Error(`token: ${r.status}`);
  return r.json('access_token');
}

export default function (token) {
  const n = exec.scenario.iterationInTest;
  const id = `${__ENV.RODADA}-${n}`;
  const evento = { specversion: '1.0', id, type: 'financeiro.titulo.baixado', dataversion: '1', source: 'erp/financeiro', partitionkey: `${__ENV.RODADA}/${n % 1000}`, data: { tituloId: n, valor: '150.00' } };
  const r = http.post(`${API}/v1/events`, JSON.stringify(evento), { headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'idempotency-key': id } });
  check(r, { 'aceito (202)': (x) => x.status === 202 });
}
