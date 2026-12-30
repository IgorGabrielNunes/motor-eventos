import { Controller, Get, HttpCode, Inject, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Public } from '../auth/http/access.js';
import { READINESS } from '../../shared/tokens.js';
import { runChecks, type ReadinessCheck } from './ops-server.js';

@Public()
@Controller('health')
export class HealthController {
  constructor(@Inject(READINESS) private readonly checks: ReadinessCheck[]) {}

  /** Nao verifica dependencias: reiniciar o processo nao conserta o Postgres. */
  @Get('live')
  @HttpCode(200)
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(@Res() reply: FastifyReply) {
    const { ok } = await runChecks(this.checks);
    // Sem detalhe aqui (rota publica); o motivo aparece na porta operacional.
    void reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'unavailable' });
  }
}
