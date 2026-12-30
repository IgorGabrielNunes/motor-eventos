import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assinaturaValida } from '../../examples/assinatura.mjs';
import { signWebhook } from '../../src/shared/webhook-signature.js';

const guide = readFileSync('docs/INTEGRACAO.md', 'utf8');
const row = (label: string) => new RegExp(`^\\| \\**\`?${label}\`?\\** \\| \`(.+)\` \\|$`, 'm').exec(guide)![1]!;

describe('verificacao de assinatura documentada', () => {
  const vector = { secret: row('secret'), id: row('webhook-id'), at: row('webhook-timestamp'), body: row('corpo'), signature: row('assinatura') };
  const headers = { 'webhook-id': vector.id, 'webhook-timestamp': vector.at, 'webhook-signature': vector.signature };
  const now = Number(vector.at);

  it('o caso de teste publicado confere com o exemplo', () => {
    expect(assinaturaValida(vector.secret, headers, vector.body, now)).toBe(true);
    expect(assinaturaValida(vector.secret, headers, `${vector.body} `, now)).toBe(false);
    expect(assinaturaValida(vector.secret, headers, vector.body, now + 301)).toBe(false);
    expect(assinaturaValida(vector.secret, {}, vector.body, now)).toBe(false);
  });
  it('o exemplo aceita o que o motor assina, inclusive na rotacao', () => {
    const other = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
    expect(assinaturaValida(vector.secret, signWebhook([other, vector.secret], vector.id, '{}'), '{}')).toBe(true);
    expect(assinaturaValida(vector.secret, signWebhook([other], vector.id, '{}'), '{}')).toBe(false);
  });
});
