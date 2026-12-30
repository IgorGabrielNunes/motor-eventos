import { z } from 'zod';
import { eventSchema, MAX_BATCH_ITEMS } from '../domain/event.js';

const problem = {
  type: 'object',
  description: 'RFC 9457',
  required: ['type', 'title', 'status'],
  properties: {
    type: { type: 'string', example: 'urn:motor:erro:contrato-violado' },
    title: { type: 'string' },
    status: { type: 'integer' },
    detail: { type: 'string' },
    errors: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, message: { type: 'string' } } } },
  },
};
const accepted = {
  type: 'object',
  required: ['messageId', 'eventId', 'status', 'deliveries', 'acceptedAt'],
  properties: {
    messageId: { type: 'string', format: 'uuid' },
    eventId: { type: 'string' },
    status: { type: 'string', enum: ['ROUTED', 'UNROUTED'] },
    deliveries: { type: 'integer', description: 'Quantidade de destinos que vao receber' },
    acceptedAt: { type: 'string', format: 'date-time' },
  },
};

const json = (schema: object) => ({ content: { 'application/json': { schema } } });
export const problemResponse = (description: string) => ({ description, content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } } });

const example = {
  specversion: '1.0',
  id: 'a3f1c2',
  type: 'financeiro.titulo.baixado',
  dataversion: '1',
  source: 'erp/financeiro',
  subject: 'titulo/12345',
  partitionkey: 'titulo/12345',
  time: '2026-12-30T14:11:00-03:00',
  data: { tituloId: 12345, valor: '150.00' },
};

/** Os contratos de entrada saem dos mesmos schemas zod que validam a requisicao: a documentacao nao diverge. */
export function openApiDocument(serverUrl: string, extraPaths: object = {}) {
  return {
    openapi: '3.1.0',
    info: { title: 'motor-eventos', version: '1.0.0', description: 'Ingestao de eventos com entrega ordenada e at-least-once.' },
    servers: [{ url: serverUrl }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      schemas: { CloudEvent: { ...z.toJSONSchema(eventSchema, { io: 'input' }), examples: [example] }, Accepted: accepted, Problem: problem },
    },
    paths: {
      '/oauth/token': {
        post: {
          summary: 'Emite token de acesso (client_credentials)',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  required: ['grant_type', 'client_id', 'client_secret'],
                  properties: { grant_type: { const: 'client_credentials' }, client_id: { type: 'string' }, client_secret: { type: 'string' }, scope: { type: 'string' } },
                },
              },
            },
          },
          responses: {
            200: { description: 'Token', ...json({ type: 'object', properties: { access_token: { type: 'string' }, token_type: { const: 'Bearer' }, expires_in: { type: 'integer' }, scope: { type: 'string' } } }) },
            401: problemResponse('Credenciais invalidas'),
          },
        },
      },
      '/v1/events': {
        post: {
          summary: 'Publica um evento',
          description: 'A ordem garantida e a de aceite: espere o 202 antes de enviar o proximo evento da mesma chave, ou use o lote.',
          parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 255 } }],
          requestBody: { required: true, ...json({ $ref: '#/components/schemas/CloudEvent' }) },
          responses: {
            202: {
              description: 'Aceito e persistido. Repeticao da mesma chave devolve a resposta original.',
              headers: { 'Idempotency-Replayed': { schema: { type: 'string', enum: ['true'] } } },
              ...json({ $ref: '#/components/schemas/Accepted' }),
            },
            400: problemResponse('Envelope invalido'),
            401: problemResponse('Token ausente ou invalido'),
            403: problemResponse('Sem permissao para o tipo ou source'),
            409: problemResponse('Idempotency-Key ja usada com outro conteudo'),
            413: problemResponse('Acima de 256 KB'),
            422: problemResponse('Contrato violado, tipo desconhecido ou chave de ordem ausente'),
            429: problemResponse('Limite de requisicoes'),
          },
        },
      },
      '/v1/events/batch': {
        post: {
          summary: `Publica ate ${MAX_BATCH_ITEMS} eventos, em ordem`,
          description: 'Uma transacao por item. Se um item falha, os seguintes com a mesma chave de ordem sao recusados com 424.',
          requestBody: {
            required: true,
            ...json({
              type: 'array',
              maxItems: MAX_BATCH_ITEMS,
              items: { type: 'object', required: ['idempotencyKey', 'event'], properties: { idempotencyKey: { type: 'string' }, event: { $ref: '#/components/schemas/CloudEvent' } } },
            }),
          },
          responses: { 207: { description: 'Resultado por item, na ordem enviada', ...json({ type: 'object', properties: { results: { type: 'array', items: { type: 'object' } } } }) } },
        },
      },
      ...extraPaths,
    },
  };
}
