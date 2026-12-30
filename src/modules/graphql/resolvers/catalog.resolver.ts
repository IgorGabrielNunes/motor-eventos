import { Inject } from '@nestjs/common';
import { Args, Context, Mutation, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { badRequest, notFound } from '../../../shared/errors.js';
import { CircuitBreaker } from '../../../shared/circuit/circuit-breaker.js';
import { Database, type Prisma } from '../../../shared/db/database.js';
import { isUuid } from '../../../shared/ids.js';
import type { Principal } from '../../auth/domain/principal.js';
import { CurrentPrincipal, Scopes } from '../../auth/http/access.js';
import { CatalogService, type CreateClientInput, type CreateDestinationInput, type EventTypeInput, type UpdateDestinationInput } from '../../catalog/catalog.service.js';
import type { Loaders } from '../loaders.js';
import { nullToUndefined, paginate, validIds, type PageArgs } from '../paging.js';

type StreamRow = Prisma.StreamGetPayload<object>;

const existing = (id: string, what: string): string => {
  if (!isUuid(id)) throw notFound(what);
  return id;
};

@Resolver('Destination')
export class DestinationResolver {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(CircuitBreaker) private readonly circuit: CircuitBreaker,
  ) {}

  @Query('destinations')
  @Scopes('catalog:write', 'deliveries:replay')
  destinations() {
    return this.db.client.destination.findMany({ orderBy: { name: 'asc' }, omit: { secretEnc: true, prevSecretEnc: true } });
  }

  @ResolveField('subscriptions')
  subscriptions(@Parent() destination: { id: string }, @Context('loaders') loaders: Loaders) {
    return loaders.subscriptions.load(destination.id);
  }

  @Query('destinationHealth')
  @Scopes('catalog:write', 'deliveries:replay')
  async health(@Args('destinationId') destinationId: string | null | undefined) {
    if (!validIds(destinationId)) throw notFound('Destino');
    const rows = await this.db.client.$queryRaw<{ id: string; name: string; status: string; waiting: number; inProgress: number; dead: number; blockedStreams: number; oldestPendingAt: Date | null }[]>`
      SELECT t.id, t.name, t.status,
             (SELECT count(*)::int FROM deliveries WHERE destination_id = t.id AND status = 'WAITING') AS waiting,
             (SELECT count(*)::int FROM deliveries WHERE destination_id = t.id AND status IN ('PENDING', 'QUEUED', 'DELIVERING', 'RETRYING')) AS "inProgress",
             (SELECT count(*)::int FROM deliveries WHERE destination_id = t.id AND status = 'DEAD') AS dead,
             (SELECT count(*)::int FROM streams WHERE destination_id = t.id AND blocked_at IS NOT NULL) AS "blockedStreams",
             (SELECT min(created_at) FROM deliveries WHERE destination_id = t.id AND status IN ('WAITING', 'PENDING', 'QUEUED', 'DELIVERING', 'RETRYING')) AS "oldestPendingAt"
        FROM destinations t WHERE ${destinationId ?? null}::uuid IS NULL OR t.id = ${destinationId ?? null}::uuid ORDER BY t.name`;
    return Promise.all(rows.map(async ({ id, name, ...rest }) => ({ destination: { id, name }, circuit: await this.circuit.state(id), ...rest })));
  }

  @Mutation('createDestination')
  @Scopes('catalog:write')
  create(@CurrentPrincipal() principal: Principal, @Args('input') input: CreateDestinationInput) {
    return this.catalog.createDestination(principal.name, nullToUndefined(input));
  }
  @Mutation('updateDestination')
  @Scopes('catalog:write')
  update(@CurrentPrincipal() principal: Principal, @Args('id') id: string, @Args('input') input: UpdateDestinationInput) {
    return this.catalog.updateDestination(principal.name, existing(id, 'Destino'), nullToUndefined(input));
  }
  @Mutation('pauseDestination')
  @Scopes('catalog:write')
  pause(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return this.catalog.setDestinationStatus(principal.name, existing(id, 'Destino'), 'PAUSED');
  }
  @Mutation('resumeDestination')
  @Scopes('catalog:write')
  resume(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return this.catalog.setDestinationStatus(principal.name, existing(id, 'Destino'), 'ACTIVE');
  }

  @Mutation('createSubscription')
  @Scopes('catalog:write')
  async subscribe(@CurrentPrincipal() principal: Principal, @Args('input') input: { eventType: string; version: string; destinationId: string }) {
    const row = await this.catalog.createSubscription(principal.name, { ...input, destinationId: existing(input.destinationId, 'Destino') });
    return { id: row.id, active: row.active, eventType: input.eventType, version: input.version };
  }
}

@Resolver('Stream')
export class StreamResolver {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Query('streams')
  @Scopes('catalog:write', 'deliveries:replay')
  streams(@Args('filter') filter: { destinationId?: string; blocked?: boolean; orderingKey?: string } | undefined, @Args() page: PageArgs) {
    const { blocked, ...equal } = nullToUndefined(filter ?? {});
    if (!validIds(equal.destinationId)) throw badRequest('destinationId invalido');
    return paginate(page, (take, before) =>
      this.db.client.stream.findMany({
        where: { ...equal, ...(blocked === undefined ? {} : { blockedAt: blocked ? { not: null } : null }), id: { lt: before } },
        orderBy: { id: 'desc' },
        take,
      }),
    );
  }

  @ResolveField('destination')
  destination(@Parent() stream: StreamRow, @Context('loaders') loaders: Loaders) {
    return loaders.destinations.load(stream.destinationId);
  }
  @ResolveField('lastSequence')
  lastSequence(@Parent() stream: StreamRow): string {
    return stream.lastSeq.toString();
  }
  @ResolveField('blocked')
  blocked(@Parent() stream: StreamRow): boolean {
    return stream.blockedAt !== null;
  }
  @ResolveField('queueSize')
  queueSize(@Parent() stream: StreamRow, @Context('loaders') loaders: Loaders) {
    return loaders.queueSizes.load(stream.id);
  }
}

@Resolver()
export class AdministrationResolver {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CatalogService) private readonly catalog: CatalogService,
  ) {}

  @Query('eventTypes')
  @Scopes('events:read', 'events:publish', 'catalog:write')
  eventTypes() {
    return this.db.client.eventType.findMany({ orderBy: [{ name: 'asc' }, { createdAt: 'asc' }] });
  }
  @Mutation('registerEventType')
  @Scopes('catalog:write')
  registerEventType(@CurrentPrincipal() principal: Principal, @Args('input') input: EventTypeInput) {
    return this.catalog.registerEventType(principal.name, input);
  }

  // Clientes definem quem pode o que: so `admin`, senao catalog:write viraria escalada de privilegio.
  @Mutation('createClient')
  @Scopes('admin')
  createClient(@CurrentPrincipal() principal: Principal, @Args('input') input: CreateClientInput) {
    return this.catalog.createClient(principal.name, nullToUndefined(input));
  }
  @Mutation('rotateClientSecret')
  @Scopes('admin')
  rotateClientSecret(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return this.catalog.rotateClientSecret(principal.name, existing(id, 'Cliente'));
  }
  @Mutation('disableClient')
  @Scopes('admin')
  disableClient(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return this.catalog.disableClient(principal.name, existing(id, 'Cliente'));
  }
}
