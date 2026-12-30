import { Body, Controller, Get, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Env } from '../../../config/env.js';
import { AppError } from '../../../shared/errors.js';
import { ENV } from '../../../shared/tokens.js';
import { ClientDirectory } from '../infra/client-directory.js';
import { TokenIssuer } from '../infra/jose-tokens.js';
import { SigningKeys } from '../infra/keys.js';
import { RateLimiter } from '../infra/rate-limiter.js';
import { Public } from './access.js';
import { tooManyRequests } from './auth.guard.js';

const body = z.object({ grant_type: z.string(), client_id: z.string().optional(), client_secret: z.string().optional(), scope: z.string().optional() });

/** RFC 6749 exige `error` no corpo; vai como extensao do problem+json. */
const oauthError = (status: number, error: string, detail: string) => new AppError(status, `oauth-${error.replaceAll('_', '-')}`, 'Falha na emissao do token', detail, { error });

function basicCredentials(header: string | undefined): { id: string; secret: string } | null {
  const encoded = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header ?? '')?.[1];
  if (!encoded) return null;
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return null;
  try {
    return { id: decodeURIComponent(decoded.slice(0, separator)), secret: decodeURIComponent(decoded.slice(separator + 1)) };
  } catch {
    return null;
  }
}

@Public()
@Controller()
export class TokenController {
  constructor(
    @Inject(ClientDirectory) private readonly clients: ClientDirectory,
    @Inject(TokenIssuer) private readonly issuer: TokenIssuer,
    @Inject(SigningKeys) private readonly keys: SigningKeys,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post('oauth/token')
  @HttpCode(200)
  @Header('cache-control', 'no-store')
  async token(@Body() raw: unknown, @Req() request: FastifyRequest) {
    const input = body.safeParse(raw ?? {});
    const basic = basicCredentials(request.headers.authorization);
    const id = basic?.id ?? input.data?.client_id ?? '';
    // Por IP contra varredura; por cliente contra forca bruta distribuida em um unico alvo.
    const limits = await Promise.all([
      this.limiter.take(`token-ip:${request.ip}`, this.env.RATE_LIMIT_TOKEN_PER_MINUTE),
      id ? this.limiter.take(`token-client:${id.slice(0, 64)}`, this.env.RATE_LIMIT_TOKEN_PER_MINUTE) : 0,
    ]);
    if (Math.max(...limits) > 0) throw tooManyRequests(Math.max(...limits));

    if (!input.success) throw oauthError(400, 'invalid_request', 'Informe grant_type');
    if (input.data.grant_type !== 'client_credentials') throw oauthError(400, 'unsupported_grant_type', 'Use grant_type=client_credentials');
    const secret = basic?.secret ?? input.data.client_secret ?? '';
    const client = secret ? await this.clients.authenticate(id, secret) : null;
    if (!client) throw oauthError(401, 'invalid_client', 'Credenciais invalidas');

    const requested = input.data.scope?.split(' ').filter(Boolean);
    if (requested?.some((s) => !client.scopes.has(s))) throw oauthError(400, 'invalid_scope', 'Escopo nao concedido ao cliente');
    const scopes = requested?.length ? requested : [...client.scopes];
    const { token, expiresIn } = await this.issuer.issue(client.clientId, scopes);
    return { access_token: token, token_type: 'Bearer', expires_in: expiresIn, scope: scopes.join(' ') };
  }

  @Get('.well-known/jwks.json')
  @Header('cache-control', 'public, max-age=300')
  jwks() {
    return this.keys.publicJwks;
  }
}
