import { Body, Controller, Headers, HttpCode, Inject, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Env } from '../../../config/env.js';
import { ENV } from '../../../shared/tokens.js';
import type { Principal } from '../../auth/domain/principal.js';
import { CurrentPrincipal, Scopes } from '../../auth/http/access.js';
import { tooManyRequests } from '../../auth/http/auth.guard.js';
import { RateLimiter } from '../../auth/infra/rate-limiter.js';
import { parseInput } from '../../catalog/catalog.service.js';
import { MAX_BATCH_ITEMS } from '../domain/event.js';
import { PublishEvent } from '../publish-event.js';

export const batchSchema = z.array(z.object({ idempotencyKey: z.unknown(), event: z.unknown() })).min(1).max(MAX_BATCH_ITEMS);

@Controller('v1/events')
@Scopes('events:publish')
export class EventsController {
  constructor(
    @Inject(PublishEvent) private readonly publishEvent: PublishEvent,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post()
  @HttpCode(202)
  async publish(@CurrentPrincipal() principal: Principal, @Headers('idempotency-key') key: string | undefined, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const { accepted, replayed } = await this.publishEvent.execute(principal, key, body);
    if (replayed) void reply.header('idempotency-replayed', 'true');
    return accepted;
  }

  @Post('batch')
  @HttpCode(207)
  async batch(@CurrentPrincipal() principal: Principal, @Body() body: unknown) {
    const items = parseInput(batchSchema, body);
    // O guard ja cobrou 1; o lote custa o mesmo que os envios individuais.
    const wait = items.length > 1 ? await this.limiter.take(`client:${principal.clientId}`, this.env.RATE_LIMIT_PER_MINUTE, items.length - 1) : 0;
    if (wait > 0) throw tooManyRequests(wait);
    return { results: await this.publishEvent.batch(principal, items) };
  }
}
