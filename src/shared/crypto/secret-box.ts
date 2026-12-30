import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM com rotacao por keyId. `context` entra como AAD: um texto cifrado copiado para outro
 * registro nao decifra.
 */
export class SecretBox {
  private readonly keys = new Map<string, Buffer>();
  private readonly activeKeyId: string;

  constructor(spec: string) {
    for (const item of spec.split(',')) {
      const separator = item.indexOf(':');
      const keyId = item.slice(0, separator).trim();
      const key = Buffer.from(item.slice(separator + 1).trim(), 'base64');
      if (!/^[\w-]+$/.test(keyId) || key.length !== 32) throw new Error('ENCRYPTION_KEYS: use keyId:base64 de 32 bytes');
      this.keys.set(keyId, key);
    }
    this.activeKeyId = this.keys.keys().next().value!;
  }

  encrypt(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.activeKeyId)!, iv).setAAD(Buffer.from(context));
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', this.activeKeyId, ...[iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url'))].join('.');
  }

  decrypt(sealed: string, context: string): string {
    const [version, keyId, iv, tag, data] = sealed.split('.');
    const key = this.keys.get(keyId ?? '');
    if (version !== 'v1' || !iv || !tag || data === undefined) throw new Error('segredo cifrado em formato desconhecido');
    if (!key) throw new Error(`chave de cifragem ${keyId} nao configurada`);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: 16 })
      .setAAD(Buffer.from(context))
      .setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  }

  needsRotation(sealed: string): boolean {
    return sealed.split('.')[1] !== this.activeKeyId;
  }
}
