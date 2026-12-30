import { buildSchema, GraphQLError, parse, specifiedRules, validate } from 'graphql';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/shared/db/database.js';
import { AppError } from '../../src/shared/errors.js';
import { formatError } from '../../src/modules/graphql/graphql.module.js';
import { limitsRule } from '../../src/modules/graphql/limits.js';
import { createLoaders } from '../../src/modules/graphql/loaders.js';
import { typeDefs } from '../../src/modules/graphql/schema.js';
import { createLogger } from '../../src/shared/logger.js';

const schema = buildSchema(typeDefs);
const problems = (query: string) => validate(schema, parse(query), [...specifiedRules, limitsRule]).map((e) => e.message);

describe('limites de consulta', () => {
  it('aceita consulta de tela normal', () => {
    expect(problems('query($n: Int) { messages(first: $n) { nodes { id type createdAt deliveries { id status destination { name } } } pageInfo { endCursor hasNextPage } } }')).toEqual([]);
  });
  it('recusa profundidade', () => {
    const nested = (n: number): string => (n ? `deliveries { message { ${nested(n - 1)} } }` : 'id');
    expect(problems(`{ message(id: "x") { ${nested(5)} } }`)).toContainEqual(expect.stringMatching(/profundidade/));
  });
  it('recusa excesso de aliases, inclusive vindos de fragmento', () => {
    const aliases = Array.from({ length: 6 }, (_, i) => `a${i}: id`).join(' ');
    expect(problems(`{ message(id: "x") { ${aliases} } }`)).toEqual([]);
    expect(problems(`{ x: message(id: "x") { ...F } y: message(id: "y") { ...F } } fragment F on Message { ${aliases} }`)).toContainEqual(expect.stringMatching(/aliases/));
  });
  it('recusa custo alto, e first por variavel vale o maximo', () => {
    const body = 'nodes { id deliveries { id status attempts history { number outcome error } message { id type source } } }';
    expect(problems(`{ messages(first: 5) { ${body} } }`)).toEqual([]);
    expect(problems(`query($n: Int) { messages(first: $n) { ${body} } }`)).toContainEqual(expect.stringMatching(/custo/));
  });
  it('nao trava com fragmento ciclico nem com crescimento exponencial', () => {
    expect(problems('{ message(id: "x") { ...A } } fragment A on Message { id deliveries { message { ...A } } }')).toContainEqual(expect.stringMatching(/Cannot spread fragment/));
    const bombs = Array.from({ length: 25 }, (_, i) => `fragment F${i} on Message { ${i === 24 ? 'id' : `...F${i + 1} deliveries { message { ...F${i + 1} } }`} }`).join(' ');
    const started = performance.now();
    expect(problems(`{ message(id: "x") { ...F0 } } ${bombs}`).length).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('formato de erro', () => {
  const format = formatError(createLogger('teste', 'silent'));
  it('erro de negocio usa o codigo do REST e erro interno nao vaza mensagem', () => {
    const known = new AppError(409, 'fora-de-ordem', 'Conflito', 'detalhe', { deliveryStatus: 'DEAD' });
    expect(format({ message: 'x' }, new GraphQLError('x', { originalError: known, path: ['x'] }))).toEqual({ message: 'detalhe', extensions: { type: 'urn:motor:erro:fora-de-ordem', status: 409, code: 'fora-de-ordem', deliveryStatus: 'DEAD' } });
    const internal = format({ message: 'senha do banco' }, new GraphQLError('senha do banco', { originalError: new Error('senha do banco'), path: ['x'] }));
    expect(internal).toEqual({ message: 'Erro interno', extensions: { code: 'erro-interno' } });
  });
});

describe('leituras aninhadas', () => {
  it('N linhas geram uma consulta, com o resultado na posicao de cada uma', async () => {
    const findMany = vi.fn(() => Promise.resolve([{ id: 'h1', deliveryId: 'b' }, { id: 'h2', deliveryId: 'a' }, { id: 'h3', deliveryId: 'b' }]));
    const loaders = createLoaders({ client: { deliveryAttempt: { findMany } } } as unknown as Database);
    const results = await Promise.all(['a', 'b', 'c', 'a'].map((id) => loaders.attempts.load(id)));
    expect(results.map((r) => r.map((h) => h.id))).toEqual([['h2'], ['h1', 'h3'], [], ['h2']]);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
