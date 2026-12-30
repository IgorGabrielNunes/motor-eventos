import { randomUUID } from 'node:crypto';
import { createLocalJWKSet, createRemoteJWKSet, decodeJwt, jwtVerify, SignJWT, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { unauthorized } from '../../../shared/errors.js';
import type { TokenVerifier } from '../domain/token-verifier.js';
import type { SigningKeys } from './keys.js';

export type IssuerConfig = {
  issuer: string;
  audience: string;
  /** Allowlist fixa. O `alg` do token so e aceito se estiver aqui. */
  algorithms: string[];
  /** `typ` exigido no header; ausente em IdPs que nao o emitem. */
  typ?: string;
  /** Claim com o id do cliente. */
  clientClaim: string;
  keys: JWTVerifyGetKey;
};

const externalIssuers = z.array(
  z.object({
    issuer: z.url(),
    audience: z.string().min(1),
    jwksUri: z.url(),
    algorithms: z.array(z.enum(['ES256', 'ES384', 'RS256', 'PS256', 'EdDSA'])).min(1),
    typ: z.string().optional(),
    clientClaim: z.string().default('client_id'),
  }),
);

export function localIssuer(keys: SigningKeys, issuer: string, audience: string): IssuerConfig {
  return { issuer, audience, algorithms: ['ES256'], typ: 'at+jwt', clientClaim: 'client_id', keys: createLocalJWKSet(keys.publicJwks) };
}

export function parseExternalIssuers(json: string | undefined): IssuerConfig[] {
  if (!json) return [];
  return externalIssuers.parse(JSON.parse(json)).map(({ jwksUri, typ, ...rest }) => ({ ...rest, ...(typ ? { typ } : {}), keys: createRemoteJWKSet(new URL(jwksUri)) }));
}

export class JoseTokenVerifier implements TokenVerifier {
  private readonly byIssuer: Map<string, IssuerConfig>;

  constructor(issuers: IssuerConfig[]) {
    this.byIssuer = new Map(issuers.map((i) => [i.issuer, i]));
  }

  async verify(token: string): Promise<{ clientId: string; scopes: string[] }> {
    let payload: JWTPayload;
    let config: IssuerConfig | undefined;
    try {
      // `iss` ainda nao confiavel: serve so para escolher qual configuracao vai validar tudo, inclusive o iss.
      config = this.byIssuer.get(decodeJwt(token).iss ?? '');
      if (!config) throw new Error('issuer desconhecido');
      ({ payload } = await jwtVerify(token, config.keys, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: config.algorithms,
        requiredClaims: ['exp', 'iat', config.clientClaim],
        clockTolerance: 5,
        ...(config.typ ? { typ: config.typ } : {}),
      }));
    } catch {
      // Motivo unico: detalhar ajudaria quem esta tentando forjar token.
      throw unauthorized('Token invalido ou expirado');
    }
    const clientId = payload[config.clientClaim];
    const scope = payload['scope'];
    if (typeof clientId !== 'string') throw unauthorized('Token invalido ou expirado');
    return { clientId, scopes: typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [] };
  }
}

export class TokenIssuer {
  constructor(
    private readonly keys: SigningKeys,
    private readonly options: { issuer: string; audience: string; ttlSeconds: number },
  ) {}

  async issue(clientId: string, scopes: string[]): Promise<{ token: string; expiresIn: number }> {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ client_id: clientId, scope: scopes.join(' ') })
      .setProtectedHeader({ alg: 'ES256', kid: this.keys.active.kid, typ: 'at+jwt' })
      .setIssuer(this.options.issuer)
      .setAudience(this.options.audience)
      .setSubject(clientId)
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + this.options.ttlSeconds)
      .setJti(randomUUID())
      .sign(this.keys.active.key);
    return { token, expiresIn: this.options.ttlSeconds };
  }
}
