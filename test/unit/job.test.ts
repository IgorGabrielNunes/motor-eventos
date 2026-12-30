import { describe, expect, it } from 'vitest';
import { adjustLoad, DISCARD, estimateEnd, FINALIZE, isUnavailable, isWindowOpen, nextStep, percentOf, releasableRange, shareSlots, type JobSnapshot } from '../../src/modules/jobs/domain/job.js';
import { endpoint, parsePlanPage } from '../../src/modules/jobs/infra/executor-client.js';

const snapshot = (over: Partial<JobSnapshot>): JobSnapshot => ({ status: 'RUNNING', mode: 'CHUNKED', total: 3, done: 0, failed: 0, inFlight: 0, touched: true, plan: 'DONE', finalize: null, discard: null, ...over });

describe('proximo passo do job', () => {
  it.each<[string, Partial<JobSnapshot>, ReturnType<typeof nextStep>]>([
    ['plano em andamento espera', { status: 'PLANNING', plan: 'RUNNING' }, null],
    ['plano concluido inicia os lotes', { status: 'PLANNING' }, { kind: 'enter', status: 'RUNNING' }],
    ['lotes faltando espera', { done: 2 }, null],
    ['ultimo lote dispara finalize', { done: 3 }, { kind: 'enter', status: 'FINALIZING', addChunk: FINALIZE }],
    ['ASYNC e LOCAL terminam sem finalize', { mode: 'ASYNC', total: 1, done: 1, plan: null }, { kind: 'finish', status: 'COMPLETED' }],
    ['finalize concluido termina', { status: 'FINALIZING', done: 3, finalize: 'DONE' }, { kind: 'finish', status: 'COMPLETED' }],
    ['falha espera os lotes em andamento', { failed: 1, inFlight: 1 }, null],
    ['falha sem lote em andamento encerra', { failed: 1 }, { kind: 'finish', status: 'FAILED' }],
    ['falha nunca chega ao finalize', { failed: 1, done: 3 }, { kind: 'finish', status: 'FAILED' }],
    ['plan falho encerra', { status: 'PLANNING', plan: 'FAILED' }, { kind: 'finish', status: 'FAILED' }],
    ['finalize falho encerra', { status: 'FINALIZING', done: 3, finalize: 'FAILED' }, { kind: 'finish', status: 'FAILED' }],
    ['cancelamento espera os lotes em andamento', { status: 'CANCELLING', inFlight: 1 }, null],
    ['cancelamento descarta a area temporaria', { status: 'CANCELLING' }, { kind: 'add-chunk', number: DISCARD }],
    ['descarte concluido cancela', { status: 'CANCELLING', discard: 'DONE' }, { kind: 'finish', status: 'CANCELLED' }],
    ['descarte falho nao prende o cancelamento', { status: 'CANCELLING', discard: 'FAILED' }, { kind: 'finish', status: 'CANCELLED' }],
    ['cancelado antes de tocar no executor', { status: 'CANCELLING', touched: false, plan: 'PENDING' }, { kind: 'finish', status: 'CANCELLED' }],
    ['ASYNC que terminou durante o cancelamento', { status: 'CANCELLING', mode: 'ASYNC', total: 1, done: 1 }, { kind: 'finish', status: 'COMPLETED' }],
    ['pausado nao anda', { status: 'PAUSED', done: 3 }, null],
    ['pendente nao anda', { status: 'PENDING' }, null],
  ])('%s', (_, over, expected) => expect(nextStep(snapshot(over))).toEqual(expected));
});

describe('liberacao', () => {
  it('janela fechada segura plano e lotes, mas nao a ativacao nem o descarte', () => {
    expect(releasableRange('RUNNING', false)).toBeNull();
    expect(releasableRange('PLANNING', false)).toBeNull();
    expect(releasableRange('FINALIZING', false)).toEqual({ min: FINALIZE, max: FINALIZE });
    expect(releasableRange('CANCELLING', false)).toEqual({ min: DISCARD, max: DISCARD });
    expect(releasableRange('PAUSED', true)).toBeNull();
  });
  it('divide os slots igualmente e respeita o limite de cada job', () => {
    const grande = { id: 'a', inFlight: 4, max: 10 };
    const pequeno = { id: 'b', inFlight: 0, max: 2 };
    expect(Object.fromEntries(shareSlots([grande, pequeno], 1))).toEqual({ b: 1 });
    expect(Object.fromEntries(shareSlots([grande, pequeno], 5))).toEqual({ b: 2, a: 3 });
    expect(shareSlots([], 3).size).toBe(0);
  });
  it('limite do executor cai pela metade e volta aos poucos', () => {
    let load = adjustLoad({ max: 8, current: 8, streak: 0 }, 'overloaded');
    expect(load.current).toBe(4);
    expect(adjustLoad({ max: 8, current: 1, streak: 5 }, 'overloaded')).toEqual({ max: 8, current: 1, streak: 0 });
    for (let i = 0; i < 10; i++) load = adjustLoad(load, 'success');
    expect(load.current).toBe(5);
  });
  it('so indisponibilidade abre o circuito', () => {
    expect([isUnavailable(undefined, 'connect ECONNREFUSED'), isUnavailable(503, 'HTTP 503'), isUnavailable(429, 'HTTP 429')]).toEqual([true, true, true]);
    expect([isUnavailable(500, 'HTTP 500'), isUnavailable(undefined, 'timeout')]).toEqual([false, false]);
  });
});

describe('janela de execucao', () => {
  const noite = { start: '20:00', end: '06:00', timeZone: 'America/Sao_Paulo' };
  it.each([
    ['2026-12-30T22:59:00Z', false],
    ['2026-12-30T23:00:00Z', true],
    ['2026-12-31T03:30:00Z', true],
    ['2026-12-31T08:59:00Z', true],
    ['2026-12-31T09:00:00Z', false],
  ])('20:00 as 06:00 em Sao Paulo, %s -> %s', (now, open) => expect(isWindowOpen(noite, new Date(now))).toBe(open));
  it('dentro do mesmo dia, com fim exclusivo', () => {
    const dia = { start: '08:00', end: '12:00', timeZone: 'UTC' };
    expect(['07:59', '08:00', '11:59', '12:00'].map((h) => isWindowOpen(dia, new Date(`2026-12-30T${h}:00Z`)))).toEqual([false, true, true, false]);
  });
});

describe('progresso', () => {
  const base = { status: 'RUNNING', mode: 'CHUNKED', total: 200, done: 50, reported: null, startedAt: new Date('2026-12-30T10:00:00Z') } as const;
  it('percentual e estimativa pelo ritmo', () => {
    expect(percentOf(base)).toBe(25);
    expect(estimateEnd(base, new Date('2026-12-30T10:10:00Z'))!.toISOString()).toBe('2026-12-30T10:40:00.000Z');
  });
  it('100% so quando termina', () => {
    expect(percentOf({ ...base, status: 'FINALIZING', done: 200 })).toBe(99);
    expect(percentOf({ ...base, status: 'COMPLETED', done: 200 })).toBe(100);
    expect(estimateEnd({ ...base, done: 0 }, new Date())).toBeNull();
  });
});

describe('contrato do plan', () => {
  it('aceita pagina e recusa paginacao sem fim ou formato errado', () => {
    expect(parsePlanPage({ chunks: [{ a: 1 }] }, 0)).toEqual({ chunks: [{ a: 1 }], nextCursor: null });
    expect(parsePlanPage({ chunks: [], nextCursor: 'x' }, 0)).toHaveProperty('problem');
    expect(parsePlanPage('<html>', 0)).toHaveProperty('problem');
    expect(parsePlanPage({ chunks: [{}] }, 200_000)).toHaveProperty('problem');
  });
  it('monta o endereco preservando caminho e query', () => {
    expect(endpoint('http://erp/api/lista/?filial=1', 'plan')).toBe('http://erp/api/lista/plan?filial=1');
  });
});
