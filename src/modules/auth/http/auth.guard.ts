import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { AppError, forbidden, unauthorized } from '../../../shared/errors.js';
import { hasAnyScope, type Principal, type Scope } from '../domain/principal.js';
import type { TokenVerifier } from '../domain/token-verifier.js';
import type { ClientDirectory } from '../infra/client-directory.js';
import type { RateLimiter } from '../infra/rate-limiter.js';
import { PUBLIC_KEY, requestOf, SCOPES_KEY } from './access.js';

export const tooManyRequests = (waitMs: number) =>
  new AppError(429, 'limite-excedido', 'Limite de requisicoes excedido', undefined, { retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) });

/** Guard global. Nega por padrao: rota sem marcacao explicita e recusada mesmo com token valido. */
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenVerifier,
    private readonly clients: ClientDirectory,
    private readonly limiter: RateLimiter,
    private readonly perMinute: number,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(PUBLIC_KEY, targets)) return true;
    const scopes = this.reflector.getAllAndOverride<Scope[] | undefined>(SCOPES_KEY, targets);
    if (!scopes) throw forbidden('Rota sem politica de acesso definida');

    const request = requestOf(context);
    // Em GraphQL uma requisicao passa aqui uma vez por campo raiz; autentica e conta limite so na primeira.
    request.principal ??= await this.authenticate(request.headers.authorization);
    if (!hasAnyScope(request.principal, scopes)) throw forbidden(`Escopo necessario: ${scopes.join(' ou ')}`);
    return true;
  }

  private async authenticate(header: string | undefined): Promise<Principal> {
    const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(header ?? '')?.[1];
    if (!token) throw unauthorized();
    const claims = await this.tokens.verify(token);
    const client = await this.clients.find(claims.clientId);
    if (!client) throw unauthorized('Cliente inexistente ou bloqueado');
    const wait = await this.limiter.take(`client:${client.clientId}`, this.perMinute);
    if (wait > 0) throw tooManyRequests(wait);
    // Intersecao: retirar um escopo do cadastro vale mesmo para token ja emitido.
    return { ...client, scopes: new Set(claims.scopes.filter((s) => client.scopes.has(s))) };
  }
}
