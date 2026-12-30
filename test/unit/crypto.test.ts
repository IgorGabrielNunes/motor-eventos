import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ClientSecrets, generateWebhookSecret, isWebhookSecret } from '../../src/shared/crypto/client-secret.js';
import { SecretBox } from '../../src/shared/crypto/secret-box.js';

const key = () => randomBytes(32).toString('base64');

describe('SecretBox', () => {
  it('decifra o que cifrou e rotaciona por keyId', () => {
    const old = key();
    const sealed = new SecretBox(`k1:${old}`).encrypt('segredo', 'destination:1');
    const rotated = new SecretBox(`k2:${key()},k1:${old}`);
    expect(rotated.decrypt(sealed, 'destination:1')).toBe('segredo');
    expect(rotated.needsRotation(sealed)).toBe(true);
    expect(rotated.needsRotation(rotated.encrypt('x', 'c'))).toBe(false);
  });

  it('recusa texto cifrado movido para outro registro, adulterado ou de chave ausente', () => {
    const box = new SecretBox(`k1:${key()}`);
    const sealed = box.encrypt('segredo', 'destination:1');
    expect(() => box.decrypt(sealed, 'destination:2')).toThrow();
    expect(() => box.decrypt(`${sealed.slice(0, -2)}AA`, 'destination:1')).toThrow();
    expect(() => new SecretBox(`k9:${key()}`).decrypt(sealed, 'destination:1')).toThrow(/k1/);
  });
});

describe('secrets', () => {
  it('compara por HMAC com pepper', () => {
    const secrets = new ClientSecrets('pepper');
    const secret = secrets.generate();
    expect(Buffer.from(secret, 'base64url')).toHaveLength(32);
    expect(secrets.matches(secret, secrets.hash(secret))).toBe(true);
    expect(secrets.matches('outro', secrets.hash(secret))).toBe(false);
    expect(new ClientSecrets('outro').matches(secret, secrets.hash(secret))).toBe(false);
  });

  it('gera secret no formato Standard Webhooks', () => {
    expect(isWebhookSecret(generateWebhookSecret())).toBe(true);
    expect(isWebhookSecret('whsec_curto')).toBe(false);
  });
});
