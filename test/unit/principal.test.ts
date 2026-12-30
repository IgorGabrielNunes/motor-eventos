import { describe, expect, it } from 'vitest';
import { canPublish, canUseSource, hasAnyScope, type Principal } from '../../src/modules/auth/domain/principal.js';

const principal = (over: Partial<Principal>): Principal => ({ clientId: 'c', name: 'c', scopes: new Set(), eventTypes: [], sources: [], jobDefinitions: [], ...over });

describe('autorizacao', () => {
  it('padrao de tipo respeita o limite do segmento', () => {
    const p = principal({ eventTypes: ['financeiro.*', 'rh.admissao'] });
    expect(canPublish(p, 'financeiro.titulo.baixado')).toBe(true);
    expect(canPublish(p, 'financeirox.y')).toBe(false);
    expect(canPublish(p, 'rh.admissao')).toBe(true);
    expect(canPublish(p, 'rh.admissao.x')).toBe(false);
  });

  it('nem * libera eventos do proprio motor', () => {
    expect(canPublish(principal({ eventTypes: ['*'] }), 'motor.job.concluido')).toBe(false);
  });

  it('source aceita igual ou subcaminho', () => {
    const p = principal({ sources: ['erp'] });
    expect(canUseSource(p, 'erp/financeiro')).toBe(true);
    expect(canUseSource(p, 'erpx')).toBe(false);
  });

  it('admin satisfaz qualquer escopo', () => {
    expect(hasAnyScope(principal({ scopes: new Set(['admin']) }), ['jobs:run'])).toBe(true);
    expect(hasAnyScope(principal({ scopes: new Set(['events:read']) }), ['jobs:run'])).toBe(false);
  });
});
