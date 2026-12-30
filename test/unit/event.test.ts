import { describe, expect, it } from 'vitest';
import { BatchSequence } from '../../src/modules/ingestion/domain/batch.js';
import { canonicalJson, eventSchema, hashOf, hasUnstorableText } from '../../src/modules/ingestion/domain/event.js';

describe('evento', () => {
  it('hash ignora a ordem das chaves e distingue conteudo', () => {
    expect(hashOf({ a: 1, b: { c: [1, 2], d: 'x' } })).toBe(hashOf({ b: { d: 'x', c: [1, 2] }, a: 1 }));
    expect(hashOf({ a: [1, 2] })).not.toBe(hashOf({ a: [2, 1] }));
    expect(canonicalJson({ b: undefined, a: null })).toBe('{"a":null}');
  });

  it('detecta texto que o jsonb recusa sem falso positivo', () => {
    expect(hasUnstorableText(JSON.stringify({ a: 'x\u0000' }))).toBe(true);
    expect(hasUnstorableText(JSON.stringify({ a: '\ud800' }))).toBe(true);
    expect(hasUnstorableText(JSON.stringify({ a: 'literal \\u0000 e emoji 😀' }))).toBe(false);
  });

  it('preserva extensoes CloudEvents e recusa nome invalido', () => {
    const base = { specversion: '1.0', id: '1', type: 'a', dataversion: '1', source: 's', data: {} };
    expect(eventSchema.parse({ ...base, filial: 12 })).toMatchObject({ filial: 12 });
    expect(eventSchema.safeParse({ ...base, Minha_Ext: 'x' }).success).toBe(false);
    expect(eventSchema.safeParse({ ...base, time: '30/12/2026' }).success).toBe(false);
  });
});

describe('sequencia do lote', () => {
  it('bloqueia so a chave que falhou', () => {
    const sequence = new BatchSequence();
    sequence.recordFailure({ partitionkey: 'A', subject: 'B' });
    expect(sequence.isBlocked({ subject: 'A' })).toBe(true);
    expect(sequence.isBlocked({ subject: 'B' })).toBe(false);
  });

  it('bloqueia tudo se a chave do item que falhou e ilegivel', () => {
    const sequence = new BatchSequence();
    sequence.recordFailure({ partitionkey: 7 });
    expect(sequence.isBlocked({ subject: 'B' })).toBe(true);
  });
});
