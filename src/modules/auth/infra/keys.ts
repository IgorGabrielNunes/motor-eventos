import { importJWK, type CryptoKey, type JWK, type JSONWebKeySet } from 'jose';

/** Chaves ES256 locais. Rotacao: publique a nova em segundo lugar, depois troque a ordem, depois remova a antiga. */
export class SigningKeys {
  private constructor(
    readonly active: { kid: string; key: CryptoKey },
    readonly publicJwks: JSONWebKeySet,
  ) {}

  static async load(base64Jwks: string): Promise<SigningKeys> {
    const { keys } = JSON.parse(Buffer.from(base64Jwks, 'base64').toString('utf8')) as { keys: JWK[] };
    if (!keys?.length) throw new Error('JWT_PRIVATE_JWKS: nenhuma chave');
    for (const k of keys) if (k.kty !== 'EC' || k.crv !== 'P-256' || !k.d || !k.kid) throw new Error('JWT_PRIVATE_JWKS: exige chaves EC P-256 privadas com kid');
    const first = keys[0]!;
    return new SigningKeys(
      { kid: first.kid!, key: (await importJWK(first, 'ES256')) as CryptoKey },
      // Copia campo a campo: jamais publicar `d`.
      { keys: keys.map((k) => ({ kty: k.kty, crv: k.crv, x: k.x, y: k.y, kid: k.kid, alg: 'ES256', use: 'sig' })) },
    );
  }
}
