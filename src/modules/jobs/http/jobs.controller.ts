import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseIntPipe, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { Principal } from '../../auth/domain/principal.js';
import { CurrentPrincipal, Scopes } from '../../auth/http/access.js';
import { JobService } from '../job.service.js';

@Controller('v1/jobs')
export class JobsController {
  constructor(@Inject(JobService) private readonly jobs: JobService) {}

  @Post()
  @HttpCode(202)
  @Scopes('jobs:run')
  async start(@CurrentPrincipal() principal: Principal, @Headers('idempotency-key') key: string | undefined, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const { job, replayed } = await this.jobs.start(principal, key, body);
    void reply.header('location', job.url);
    if (replayed) void reply.header('idempotency-replayed', 'true');
    return { jobId: job.jobId, status: job.status, url: job.url };
  }

  @Get(':id')
  @Scopes('jobs:read')
  get(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.jobs.get(principal, id);
  }

  @Post(':id/cancel')
  @HttpCode(202)
  @Scopes('jobs:run')
  cancel(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.jobs.control(principal, id, 'cancel');
  }

  @Post(':id/pause')
  @HttpCode(202)
  @Scopes('jobs:run')
  pause(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.jobs.control(principal, id, 'pause');
  }

  @Post(':id/resume')
  @HttpCode(202)
  @Scopes('jobs:run')
  resume(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.jobs.control(principal, id, 'resume');
  }

  @Post(':id/retry-failed')
  @HttpCode(202)
  @Scopes('jobs:run')
  retryFailed(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.jobs.control(principal, id, 'retry-failed');
  }

  @Post(':id/chunks/:number/heartbeat')
  @HttpCode(200)
  @Scopes('jobs:callback')
  heartbeat(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Param('number', ParseIntPipe) number: number, @Body() body: unknown) {
    return this.jobs.heartbeat(principal, id, number, body);
  }

  @Post(':id/chunks/:number/complete')
  @HttpCode(204)
  @Scopes('jobs:callback')
  complete(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Param('number', ParseIntPipe) number: number, @Body() body: unknown) {
    return this.jobs.complete(principal, id, number, body);
  }

  @Post(':id/chunks/:number/fail')
  @HttpCode(204)
  @Scopes('jobs:callback')
  fail(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Param('number', ParseIntPipe) number: number, @Body() body: unknown) {
    return this.jobs.fail(principal, id, number, body);
  }
}
