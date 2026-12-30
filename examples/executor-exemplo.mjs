// Sistema executor minimo, no papel do ERP.
//   /listapreco/{plan,execute,finalize,discard}  modo CHUNKED: recalcula 100 mil itens em lotes
//   /fechamento/start                            modo ASYNC: rotina longa com heartbeat e conclusao por callback
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as esperar } from 'node:timers/promises';
import { assinaturaValida, lerCorpo, log, responder } from './assinatura.mjs';

const { SECRET, MOTOR_URL = 'http://api:3000', CLIENT_ID, CLIENT_SECRET, PORT = '4100' } = process.env;
if (!SECRET || !CLIENT_ID || !CLIENT_SECRET) throw new Error('SECRET, CLIENT_ID e CLIENT_SECRET sao obrigatorios');
const TOTAL_ITENS = Number(process.env.TOTAL_ITENS ?? 100_000);
const ITENS_POR_LOTE = Number(process.env.ITENS_POR_LOTE ?? 1_000);
const LOTES_POR_PAGINA = 40;
/** Tempo de banco simulado por lote. Em producao, mire de 10 a 30 s por lote. */
const LOTE_MS = Number(process.env.LOTE_MS ?? 300);

// ---- CHUNKED. No ERP: tabela temporaria com chave (jobId, lote, item) e tabela de versoes. Ver docs/JOBS.md.
const temporaria = new Map(); // jobId -> Map(lote -> precos)
const versoes = new Map(); // lista -> { jobId, precos }

const listaPreco = {
  /** So faixas, nunca os itens: o plano fica guardado no motor. */
  plan({ cursor }) {
    const totalLotes = Math.ceil(TOTAL_ITENS / ITENS_POR_LOTE);
    const inicio = cursor ?? 0;
    const fim = Math.min(inicio + LOTES_POR_PAGINA, totalLotes);
    const chunks = Array.from({ length: fim - inicio }, (_, i) => {
      const primeiro = (inicio + i) * ITENS_POR_LOTE + 1;
      return { de: primeiro, ate: Math.min(primeiro + ITENS_POR_LOTE - 1, TOTAL_ITENS) };
    });
    return { chunks, nextCursor: fim < totalLotes ? fim : null };
  },
  /** Repetir o lote substitui o resultado anterior: idempotente por (jobId, lote). */
  async execute({ jobId, chunk, chunkParams: { de, ate }, params: { reajuste = 0 } }) {
    await esperar(LOTE_MS);
    const precos = new Map();
    for (let item = de; item <= ate; item++) {
      const custoCentavos = 1_000 + ((item * 7_919) % 90_000);
      precos.set(item, Math.round(custoCentavos * 1.35 * (1 + reajuste / 100)));
    }
    if (!temporaria.has(jobId)) temporaria.set(jobId, new Map());
    temporaria.get(jobId).set(chunk, precos);
    return { itens: precos.size };
  },
  /** Troca a versao ativa de uma vez. Quem consulta ve a lista antiga inteira ou a nova inteira. */
  finalize({ jobId, totalChunks, params: { lista } }) {
    if (versoes.get(lista)?.jobId !== jobId) {
      const lotes = temporaria.get(jobId);
      if (lotes?.size !== totalChunks) throw new Error(`area temporaria com ${lotes?.size ?? 0} de ${totalChunks} lotes`);
      versoes.set(lista, { jobId, precos: new Map([...lotes.values()].flatMap((l) => [...l])) });
      temporaria.delete(jobId);
      log({ resultado: 'lista ativada', lista, jobId, itens: versoes.get(lista).precos.size });
    }
    return { lista, itens: versoes.get(lista).precos.size };
  },
  discard({ jobId }) {
    temporaria.delete(jobId);
    log({ resultado: 'area temporaria descartada', jobId });
    return {};
  },
};

// ---- ASYNC
let token = { valor: '', expira: 0 };
async function motor(caminho, corpo) {
  if (Date.now() > token.expira) {
    const r = await fetch(`${MOTOR_URL}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET }) });
    if (!r.ok) throw new Error(`token: ${r.status}`);
    const { access_token, expires_in } = await r.json();
    token = { valor: access_token, expira: Date.now() + (expires_in - 30) * 1000 };
  }
  return fetch(`${MOTOR_URL}${caminho}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token.valor}` }, body: JSON.stringify(corpo) });
}
/** O desfecho nao pode se perder por uma queda breve do motor. Repetir com o mesmo token e aceito. */
async function encerrar(caminho, corpo) {
  for (let tentativa = 1; tentativa <= 20; tentativa++) {
    const status = await motor(caminho, corpo).then((r) => r.status, () => 0);
    if (status === 204 || status === 409) return status;
    await esperar(Math.min(1_000 * tentativa, 15_000));
  }
  log({ resultado: 'motor nao recebeu o desfecho', caminho });
}

async function fechamento({ jobId, attemptToken, callbackPath, params: { segundos = 20 } }) {
  const protocolo = randomUUID();
  const passos = Math.max(1, Math.ceil(segundos / 2));
  try {
    for (let passo = 1; passo <= passos; passo++) {
      await esperar((segundos * 1000) / passos);
      const r = await motor(`${callbackPath}/heartbeat`, { attemptToken, progress: Math.round((passo / passos) * 100) }).catch(() => null);
      // 409: esta execucao foi substituida ou dada como perdida. Continuar poderia gravar por cima da nova.
      if (r?.status === 409) return log({ resultado: 'execucao substituida, interrompida', jobId });
      if (r?.ok && (await r.json()).cancelRequested) return log({ resultado: 'cancelado a pedido', jobId, status: await encerrar(`${callbackPath}/fail`, { attemptToken, error: 'cancelado a pedido' }) });
    }
    log({ resultado: 'fechamento concluido', jobId, status: await encerrar(`${callbackPath}/complete`, { attemptToken, result: { protocolo } }) });
  } catch (err) {
    log({ resultado: 'fechamento falhou', jobId, erro: err.message });
    await encerrar(`${callbackPath}/fail`, { attemptToken, error: err.message });
  }
}
const iniciados = new Set();

createServer(async (req, res) => {
  if (req.url === '/health') return responder(res, 200, { status: 'ok' });
  const consulta = /^\/listapreco\/([^/]+)\/itens\/(\d+)$/.exec(req.url);
  if (req.method === 'GET' && consulta) {
    const versao = versoes.get(consulta[1]);
    return versao ? responder(res, 200, { versao: versao.jobId, item: Number(consulta[2]), precoCentavos: versao.precos.get(Number(consulta[2])) ?? null }) : responder(res, 404);
  }
  const corpo = await lerCorpo(req);
  if (req.method !== 'POST' || !assinaturaValida(SECRET, req.headers, corpo)) return responder(res, 401, { erro: 'assinatura invalida' });
  const pedido = JSON.parse(corpo);
  try {
    if (req.url === '/fechamento/start') {
      // Repeticao do mesmo disparo nao pode iniciar a rotina duas vezes.
      if (!iniciados.has(pedido.attemptToken)) {
        iniciados.add(pedido.attemptToken);
        void fechamento(pedido);
      }
      return responder(res, 202, {});
    }
    const acao = /^\/listapreco\/(plan|execute|finalize|discard)$/.exec(req.url)?.[1];
    if (!acao) return responder(res, 404, { erro: 'rota inexistente' });
    responder(res, 200, await listaPreco[acao](pedido));
  } catch (err) {
    log({ resultado: 'erro', rota: req.url, erro: err.message });
    responder(res, 500, { erro: err.message });
  }
}).listen(Number(PORT), () => log({ resultado: `executor-exemplo na porta ${PORT}` }));
