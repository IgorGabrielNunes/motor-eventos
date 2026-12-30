import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCIA_S = 5 * 60;

/**
 * Standard Webhooks: HMAC-SHA-256 de `id.timestamp.corpo`. Use o corpo BRUTO: reserializar o JSON muda os bytes.
 * O header pode trazer varias assinaturas (rotacao de secret); basta uma conferir.
 */
export function assinaturaValida(secret, headers, corpo, agora = Date.now() / 1000) {
  const id = headers['webhook-id'];
  const momento = headers['webhook-timestamp'];
  if (!id || !momento || Math.abs(agora - Number(momento)) > TOLERANCIA_S || Number.isNaN(Number(momento))) return false;
  const esperada = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${momento}.${corpo}`).digest();
  return String(headers['webhook-signature'] ?? '').split(' ').some((parte) => {
    const recebida = Buffer.from(parte.replace(/^v1,/, ''), 'base64');
    return recebida.length === esperada.length && timingSafeEqual(recebida, esperada);
  });
}

export async function lerCorpo(req) {
  const partes = [];
  for await (const parte of req) partes.push(parte);
  return Buffer.concat(partes).toString('utf8');
}

export const log = (campos) => console.log(JSON.stringify({ hora: new Date().toISOString(), ...campos }));
export const responder = (res, status, corpo) => res.writeHead(status, { 'content-type': 'application/json' }).end(corpo === undefined ? '' : JSON.stringify(corpo));
