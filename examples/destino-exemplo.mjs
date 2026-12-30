// Sistema de destino minimo: confere a assinatura, descarta repeticao e simula falhas.
// `data.simular` no evento: "500" e "timeout" (falha duas vezes e depois aceita) ou "400" (sempre recusa).
import { createServer } from 'node:http';
import { assinaturaValida, lerCorpo, log, responder } from './assinatura.mjs';

const { SECRET, PORT = '4000' } = process.env;
if (!SECRET) throw new Error('SECRET obrigatorio (whsec_...)');
const FALHAS_ANTES_DE_ACEITAR = 2;

// Em producao, grave o webhook-id em uma tabela com chave unica, na MESMA transacao do efeito.
const processados = new Set();
const falhas = new Map();

createServer(async (req, res) => {
  if (req.url === '/health') return responder(res, 200, { status: 'ok' });
  if (req.method !== 'POST') return responder(res, 404);
  const corpo = await lerCorpo(req);
  if (!assinaturaValida(SECRET, req.headers, corpo)) {
    log({ resultado: 'assinatura invalida' });
    return responder(res, 401, { erro: 'assinatura invalida' });
  }
  const id = req.headers['webhook-id'];
  const evento = JSON.parse(corpo);
  const resumo = { webhookId: id, tipo: evento.type, chave: req.headers['x-motor-ordering-key'], sequencia: Number(req.headers['x-motor-sequence']), tentativa: Number(req.headers['x-motor-attempt']) };
  if (processados.has(id)) {
    log({ resultado: 'repetido, ignorado', ...resumo });
    return responder(res, 200, { repetido: true });
  }
  const { simular } = evento.data ?? {};
  if (simular === '400') {
    log({ resultado: '400 simulado', ...resumo });
    return responder(res, 400, { erro: 'simulado' });
  }
  const anteriores = falhas.get(id) ?? 0;
  if ((simular === '500' || simular === 'timeout') && anteriores < FALHAS_ANTES_DE_ACEITAR) {
    falhas.set(id, anteriores + 1);
    log({ resultado: `${simular} simulado`, ...resumo });
    if (simular === 'timeout') return; // o motor desiste no prazo e fecha a conexao
    return responder(res, 500, { erro: 'simulado' });
  }
  processados.add(id);
  falhas.delete(id);
  log({ resultado: 'processado', ...resumo });
  responder(res, 200, { ok: true });
}).listen(Number(PORT), () => log({ resultado: `destino-exemplo na porta ${PORT}` }));
