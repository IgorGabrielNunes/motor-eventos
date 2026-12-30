import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { Principal, Scope } from '../domain/principal.js';

export const PUBLIC_KEY = 'motor:public';
export const SCOPES_KEY = 'motor:scopes';

/** Rota sem autenticacao. Precisa ser explicita: sem @Public nem @Scopes o guard recusa. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** Basta um dos escopos; `admin` sempre passa. */
export const Scopes = (...scopes: [Scope, ...Scope[]]) => SetMetadata(SCOPES_KEY, scopes);

export type AuthenticatedRequest = FastifyRequest & { principal?: Principal };

/** Requisicao HTTP por tras do contexto, seja controller REST ou resolver GraphQL. */
export function requestOf(context: ExecutionContext): AuthenticatedRequest {
  if (context.getType<string>() === 'graphql') return context.getArgByIndex<{ req: AuthenticatedRequest }>(2).req;
  return context.switchToHttp().getRequest<AuthenticatedRequest>();
}

export const CurrentPrincipal = createParamDecorator((_: unknown, context: ExecutionContext): Principal => requestOf(context).principal!);
