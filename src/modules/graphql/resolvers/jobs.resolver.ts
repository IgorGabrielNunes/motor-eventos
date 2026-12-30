import { Inject } from '@nestjs/common';
import { Args, Context, Mutation, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { Database } from '../../../shared/db/database.js';
import { isUuid } from '../../../shared/ids.js';
import { isAdmin, type Principal } from '../../auth/domain/principal.js';
import { CurrentPrincipal, Scopes } from '../../auth/http/access.js';
import type { JobStatus } from '../../jobs/domain/job.js';
import { JobService, type JobControl, type JobDefinitionInput, type JobView } from '../../jobs/job.service.js';
import type { Loaders } from '../loaders.js';
import { nullToUndefined, paginate, type PageArgs } from '../paging.js';

const toGraphql = ({ jobId, ...job }: JobView) => ({ id: jobId, ...job });

@Resolver('Job')
export class JobResolver {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(JobService) private readonly service: JobService,
  ) {}

  @Query('job')
  @Scopes('jobs:read')
  async job(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    const own = isUuid(id) && (await this.db.client.job.findFirst({ where: { id, ...(isAdmin(principal) ? {} : { clientId: principal.clientId }) }, select: { id: true } }));
    return own ? toGraphql((await this.service.views([id])).get(id)!) : null;
  }

  @Query('jobs')
  @Scopes('jobs:read')
  async jobs(@CurrentPrincipal() principal: Principal, @Args('filter') filter: { definition?: string; status?: JobStatus[]; concurrencyKey?: string } | undefined, @Args() page: PageArgs) {
    const { definition, status, concurrencyKey } = nullToUndefined(filter ?? {});
    const { nodes, pageInfo } = await paginate(page, (take, before) =>
      this.db.client.job.findMany({
        where: {
          ...(isAdmin(principal) ? {} : { clientId: principal.clientId }),
          ...(definition ? { definition: { name: definition } } : {}),
          ...(status ? { status: { in: status } } : {}),
          ...(concurrencyKey ? { concurrencyKey } : {}),
          id: { lt: before },
        },
        orderBy: { id: 'desc' },
        take,
        select: { id: true },
      }),
    );
    const views = await this.service.views(nodes.map((n) => n.id));
    return { nodes: nodes.map((n) => toGraphql(views.get(n.id)!)), pageInfo };
  }

  @Mutation('startJob')
  @Scopes('jobs:run')
  async start(@CurrentPrincipal() principal: Principal, @Args('idempotencyKey') key: string, @Args('input') input: { runAfter?: Date }) {
    const { runAfter, ...rest } = nullToUndefined(input);
    return toGraphql((await this.service.start(principal, key, { ...rest, ...(runAfter ? { runAfter: runAfter.toISOString() } : {}) })).job);
  }
  @Mutation('cancelJob')
  @Scopes('jobs:run')
  cancel(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return this.control(principal, id, 'cancel');
  }
  @Mutation('pauseJob')
  @Scopes('jobs:run')
  pause(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return this.control(principal, id, 'pause');
  }
  @Mutation('resumeJob')
  @Scopes('jobs:run')
  resume(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return this.control(principal, id, 'resume');
  }
  @Mutation('retryFailedChunks')
  @Scopes('jobs:run')
  retryFailed(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return this.control(principal, id, 'retry-failed');
  }
  private async control(principal: Principal, id: string, action: JobControl) {
    return toGraphql(await this.service.control(principal, id, action));
  }
}

@Resolver('JobDefinition')
export class JobDefinitionResolver {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(JobService) private readonly service: JobService,
  ) {}

  @Query('jobDefinitions')
  @Scopes('jobs:read', 'jobs:run', 'catalog:write')
  jobDefinitions() {
    return this.db.client.jobDefinition.findMany({ orderBy: [{ name: 'asc' }, { version: 'desc' }] });
  }
  @ResolveField('destination')
  destination(@Parent() definition: { destinationId: string | null }, @Context('loaders') loaders: Loaders) {
    return definition.destinationId ? loaders.destinations.load(definition.destinationId) : null;
  }
  @Mutation('registerJobDefinition')
  @Scopes('catalog:write')
  register(@CurrentPrincipal() principal: Principal, @Args('input') input: JobDefinitionInput) {
    const { window, ...rest } = nullToUndefined(input);
    return this.service.registerDefinition(principal.name, { ...rest, ...(window ? { window: nullToUndefined(window) } : {}) });
  }
}
