import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * HMAC com pepper basta porque o secret tem 256 bits de entropia: nao ha dicionario a percorrer.
 * KDF lento (argon2) so gastaria CPU a cada token.
 */
export class ClientSecrets {
  constructor(private readonly pepper: string) {}

  generate(): string {
    return randomBytes(32).toString('base64url');
  }

  hash(secret: string): string {
    return createHmac('sha256', this.pepper).update(secret).digest('hex');
  }

  matches(secret: string, expectedHash: string): boolean {
    const actual = Buffer.from(this.hash(secret), 'hex');
    const expected = Buffer.from(expectedHash, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
}

/** Formato do Standard Webhooks. */
export const generateWebhookSecret = (): string => `whsec_${randomBytes(32).toString('base64')}`;
export const isWebhookSecret = (value: string): boolean => /^whsec_[A-Za-z0-9+/]+=*$/.test(value) && Buffer.from(value.slice(6), 'base64').length >= 24;
