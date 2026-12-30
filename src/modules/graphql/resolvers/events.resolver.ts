import { Inject } from '@nestjs/common';
import { Args, Context, Mutation, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { badRequest, AppError, notFound } from '../../../shared/errors.js';
import { Database, type Prisma } from '../../../shared/db/database.js';
import { isUuid } from '../../../shared/ids.js';
import { isAdmin, type Principal } from '../../auth/domain/principal.js';
import { CurrentPrincipal, Scopes } from '../../auth/http/access.js';
import { DeliveryOperations, type Operator, type ReplayFilter } from '../../delivery/infra/delivery-operations.js';
import type { DeliveryStatus } from '../../delivery/domain/delivery.js';
import { PublishEvent } from '../../ingestion/publish-event.js';
import type { Loaders } from '../loaders.js';
import { nullToUndefined, paginate, validIds, type PageArgs } from '../paging.js';

type MessageRow = Prisma.MessageGetPayload<object>;
type DeliveryRow = Prisma.DeliveryGetPayload<object>;
type MessageFilter = { type?: string; status?: string; partitionKey?: string; from?: Date; to?: Date };
type DeliveryFilter = { destinationId?: string; messageId?: string; streamId?: string; status?: DeliveryStatus[] };

const MAX_BULK_REPLAY = 500;

/** Sem `admin`, cada cliente so enxerga as proprias mensagens. */
const ownMessages = (p: Principal): Prisma.MessageWhereInput => (isAdmin(p) ? {} : { clientId: p.clientId });
const operator = (p: Principal): Operator => ({ name: p.name, ownerId: isAdmin(p) ? null : p.clientId });

@Resolver('Message')
export class MessageResolver {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PublishEvent) private readonly publishEvent: PublishEvent,
  ) {}

  @Query('message')
  @Scopes('events:read')
  message(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    return isUuid(id) ? this.db.client.message.findFirst({ where: { id, ...ownMessages(principal) } }) : null;
  }

  @Query('messages')
  @Scopes('events:read')
  messages(@CurrentPrincipal() principal: Principal, @Args('filter') filter: MessageFilter | undefined, @Args() page: PageArgs) {
    const { from, to, ...equal } = nullToUndefined(filter ?? {});
    return paginate(page, (take, before) =>
      this.db.client.message.findMany({
        where: { ...ownMessages(principal), ...equal, createdAt: { gte: from, lt: to }, id: { lt: before } },
        orderBy: { id: 'desc' },
        take,
      }),
    );
  }

  @ResolveField('eventId')
  eventId(@Parent() message: MessageRow): string {
    return (message.envelope as { id: string }).id;
  }

  @ResolveField('deliveries')
  deliveries(@Parent() message: MessageRow, @Context('loaders') loaders: Loaders) {
    return loaders.deliveriesByMessage.load(message.id);
  }

  @Mutation('publishEvent')
  @Scopes('events:publish')
  async publish(@CurrentPrincipal() principal: Principal, @Args('idempotencyKey') key: string, @Args('event') event: { extensions?: unknown } & Record<string, unknown>) {
    const { extensions, ...attributes } = nullToUndefined(event);
    // Extensao com nome de atributo padrao nao pode sobrescrever o que o schema GraphQL validou.
    const { accepted, replayed } = await this.publishEvent.execute(principal, key, { ...(extensions as object | undefined), ...attributes });
    return { ...accepted, acceptedAt: new Date(accepted.acceptedAt), replayed };
  }
}

@Resolver('Delivery')
export class DeliveryResolver {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(DeliveryOperations) private readonly operations: DeliveryOperations,
  ) {}

  @Query('deliveries')
  @Scopes('events:read')
  deliveries(@CurrentPrincipal() principal: Principal, @Args('filter') filter: DeliveryFilter | undefined, @Args() page: PageArgs) {
    const { status, ...ids } = nullToUndefined(filter ?? {});
    if (!validIds(...Object.values(ids))) throw badRequest('Id invalido no filtro');
    return paginate(page, (take, before) =>
      this.db.client.delivery.findMany({
        where: { ...ids, ...(status ? { status: { in: status } } : {}), ...(isAdmin(principal) ? {} : { message: ownMessages(principal) }), id: { lt: before } },
        orderBy: { id: 'desc' },
        take,
      }),
    );
  }

  @ResolveField('sequence')
  sequence(@Parent() delivery: DeliveryRow): string | null {
    return delivery.seq?.toString() ?? null;
  }
  @ResolveField('message')
  message(@Parent() delivery: DeliveryRow, @Context('loaders') loaders: Loaders) {
    return loaders.messages.load(delivery.messageId);
  }
  @ResolveField('destination')
  destination(@Parent() delivery: DeliveryRow, @Context('loaders') loaders: Loaders) {
    return loaders.destinations.load(delivery.destinationId);
  }
  @ResolveField('history')
  history(@Parent() delivery: DeliveryRow, @Context('loaders') loaders: Loaders) {
    return loaders.attempts.load(delivery.id);
  }

  @Mutation('replayDelivery')
  @Scopes('deliveries:replay')
  async replay(@CurrentPrincipal() principal: Principal, @Args('id') id: string, @Args('allowOutOfOrder') allowOutOfOrder: boolean | null) {
    await this.operations.replay(operator(principal), this.checked(id), allowOutOfOrder ?? false);
    return this.reload(id);
  }

  @Mutation('skipDelivery')
  @Scopes('deliveries:replay')
  async skip(@CurrentPrincipal() principal: Principal, @Args('id') id: string, @Args('reason') reason: string) {
    if (!reason.trim() || reason.length > 500) throw badRequest('Informe o motivo, com ate 500 caracteres');
    await this.operations.skip(operator(principal), this.checked(id), reason.trim());
    return this.reload(id);
  }

  @Mutation('cancelDelivery')
  @Scopes('deliveries:replay')
  async cancel(@CurrentPrincipal() principal: Principal, @Args('id') id: string) {
    await this.operations.cancel(operator(principal), this.checked(id));
    return this.reload(id);
  }

  @Mutation('replayDeliveries')
  @Scopes('deliveries:replay')
  async replayMany(
    @CurrentPrincipal() principal: Principal,
    @Args('filter') filter: ReplayFilter,
    @Args('limit') limitArg: number | null,
    @Args('dryRun') dryRun: boolean | null,
    @Args('allowOutOfOrder') allowOutOfOrder: boolean | null,
  ) {
    const limit = limitArg ?? 100;
    if (limit < 1 || limit > MAX_BULK_REPLAY) throw badRequest(`limit deve ficar entre 1 e ${MAX_BULK_REPLAY}`);
    if (!filter.destinationId && !filter.eventType && !filter.from && !filter.to) throw badRequest('Informe destino, tipo de evento ou periodo: reenvio sem filtro nao e permitido');
    if (!validIds(filter.destinationId)) throw badRequest('destinationId invalido');
    const who = operator(principal);
    const { ids, matched } = await this.operations.findReplayable(who, filter, limit);
    if (dryRun) return { dryRun: true, matched, deliveryIds: ids, failures: [] };
    const done: string[] = [];
    const failures: { deliveryId: string; code: string; reason: string }[] = [];
    // Uma transacao por entrega: uma recusa nao desfaz as demais.
    for (const id of ids) {
      try {
        await this.operations.replay(who, id, allowOutOfOrder ?? false);
        done.push(id);
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        failures.push({ deliveryId: id, code: err.code, reason: err.message });
      }
    }
    return { dryRun: false, matched, deliveryIds: done, failures };
  }

  private checked(id: string): string {
    if (!isUuid(id)) throw notFound('Entrega');
    return id;
  }
  private reload(id: string) {
    return this.db.client.delivery.findUniqueOrThrow({ where: { id } });
  }
}
