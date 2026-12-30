let counter = 0;

export const TITULO = 'financeiro.titulo.baixado';
export const TITULO_SCHEMA = {
  type: 'object',
  required: ['tituloId'],
  properties: { tituloId: { type: 'integer' }, valor: { type: 'string', pattern: '^\\d+\\.\\d{2}$' } },
};

export function buildEvent(over: Record<string, unknown> = {}) {
  const id = `evt-${++counter}`;
  return { specversion: '1.0', id, type: TITULO, dataversion: '1', source: 'erp/financeiro', subject: 'titulo/1', time: '2026-12-30T14:11:00-03:00', data: { tituloId: 1, valor: '150.00' }, ...over };
}
