import { Catch, HttpException, Inject, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { AppError, toProblem } from '../errors.js';
import type { Logger } from '../logger.js';
import { LOGGER } from '../tokens.js';

const TITLES: Record<number, [code: string, title: string]> = {
  400: ['requisicao-invalida', 'Requisicao invalida'],
  404: ['nao-encontrado', 'Nao encontrado'],
  413: ['conteudo-muito-grande', 'Conteudo acima do limite'],
  415: ['tipo-nao-suportado', 'Content-Type nao suportado'],
};

/** Converte qualquer excecao em AppError. Detalhe interno nunca chega ao cliente. */
export function normalizeError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const status = err instanceof HttpException ? err.getStatus() : (err as { statusCode?: number } | null)?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    const [code, title] = TITLES[status] ?? ['erro-do-cliente', 'Requisicao recusada'];
    return new AppError(status, code, title);
  }
  return new AppError(500, 'erro-interno', 'Erro interno');
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(@Inject(LOGGER) private readonly logger: Logger) {}

  catch(err: unknown, host: ArgumentsHost): void {
    // Em GraphQL quem formata e o Apollo (formatError).
    if (host.getType<string>() === 'graphql') throw err;
    const problem = normalizeError(err);
    if (problem.status >= 500) this.logger.error({ err }, 'erro nao tratado na requisicao');
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const retryAfter = problem.extra['retryAfterSeconds'];
    if (typeof retryAfter === 'number') void reply.header('retry-after', String(retryAfter));
    if (problem.status === 401) void reply.header('www-authenticate', 'Bearer');
    void reply.status(problem.status).type('application/problem+json').send(toProblem(problem));
  }
}
