import { z } from 'zod';
import { problemResponse } from '../../ingestion/http/openapi.js';
import { JOB_STATUSES } from '../domain/job.js';
import { completeInput, failInput, heartbeatInput, startInput } from '../job.service.js';

const json = (schema: object) => ({ content: { 'application/json': { schema } } });
const body = (schema: z.ZodType) => ({ required: true, ...json(z.toJSONSchema(schema, { io: 'input' })) });
const id = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const number = { name: 'number', in: 'path', required: true, description: 'Sempre 1 no modo ASYNC', schema: { type: 'integer' } };
const nullable = (type: string, format?: string) => ({ type: [type, 'null'], ...(format ? { format } : {}) });

const job = {
  type: 'object',
  properties: {
    jobId: { type: 'string', format: 'uuid' },
    definition: { type: 'string' },
    version: { type: 'integer' },
    mode: { type: 'string', enum: ['CHUNKED', 'ASYNC', 'LOCAL'] },
    status: { type: 'string', enum: JOB_STATUSES },
    percent: { type: 'integer' },
    chunks: { type: 'object', properties: { total: { type: 'integer' }, done: { type: 'integer' }, failed: { type: 'integer' } } },
    concurrencyKey: nullable('string'),
    runAfter: nullable('string', 'date-time'),
    createdAt: { type: 'string', format: 'date-time' },
    startedAt: nullable('string', 'date-time'),
    finishedAt: nullable('string', 'date-time'),
    estimatedEndAt: nullable('string', 'date-time'),
    error: nullable('string'),
    result: nullable('object'),
    url: { type: 'string' },
  },
};
const control = (summary: string) => ({
  post: { summary, parameters: [id], responses: { 202: { description: 'Estado apos o pedido', ...json(job) }, 404: problemResponse('Job inexistente ou de outro cliente'), 409: problemResponse('Impossivel no estado atual') } },
});
const callback = (summary: string, schema: z.ZodType, success: object) => ({
  post: { summary, parameters: [id, number], requestBody: body(schema), responses: { ...success, 403: problemResponse('Nao e o executor deste job'), 409: problemResponse('attemptToken antigo: interrompa a rotina') } },
});
const noContent = { 204: { description: 'Registrado. Repetir com o mesmo token e aceito.' } };

export const jobPaths = {
  '/v1/jobs': {
    post: {
      summary: 'Inicia um processo em segundo plano',
      parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 255 } }],
      requestBody: body(startInput),
      responses: {
        202: {
          description: 'Aceito',
          headers: { Location: { schema: { type: 'string' } }, 'Idempotency-Replayed': { schema: { type: 'string', enum: ['true'] } } },
          ...json({ type: 'object', properties: { jobId: { type: 'string', format: 'uuid' }, status: { type: 'string', enum: JOB_STATUSES }, url: { type: 'string' } } }),
        },
        403: problemResponse('Cliente nao autorizado para a definicao'),
        409: problemResponse('Idempotency-Key com outro conteudo, ou job ativo na mesma chave com politica REJECT'),
        422: problemResponse('Definicao desconhecida ou parametros fora do contrato'),
      },
    },
  },
  '/v1/jobs/{id}': { get: { summary: 'Situacao e progresso', parameters: [id], responses: { 200: { description: 'Job', ...json(job) }, 404: problemResponse('Job inexistente ou de outro cliente') } } },
  '/v1/jobs/{id}/cancel': control('Cancela; lotes em andamento terminam e a area temporaria e descartada'),
  '/v1/jobs/{id}/pause': control('Pausa a liberacao de lotes'),
  '/v1/jobs/{id}/resume': control('Retoma um job pausado'),
  '/v1/jobs/{id}/retry-failed': control('Retoma um job FAILED do ponto em que parou'),
  '/v1/jobs/{id}/chunks/{number}/heartbeat': callback('ASYNC: sinal de vida, com progresso opcional', heartbeatInput, {
    200: { description: 'cancelRequested=true pede que a rotina pare', ...json({ type: 'object', properties: { cancelRequested: { type: 'boolean' } } }) },
  }),
  '/v1/jobs/{id}/chunks/{number}/complete': callback('ASYNC: rotina concluida', completeInput, noContent),
  '/v1/jobs/{id}/chunks/{number}/fail': callback('ASYNC: rotina falhou', failInput, noContent),
};
