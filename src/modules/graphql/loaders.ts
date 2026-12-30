import DataLoader from 'dataloader';
import type { Database, Prisma } from '../../shared/db/database.js';

type DeliveryRow = Prisma.DeliveryGetPayload<object>;

const byKey = <K, V>(keys: readonly K[], rows: V[], key: (row: V) => K): (V | null)[] => {
  const map = new Map(rows.map((r) => [key(r), r]));
  return keys.map((k) => map.get(k) ?? null);
};
const grouped = <K, V>(keys: readonly K[], rows: V[], key: (row: V) => K): V[][] => {
  const map = Map.groupBy(rows, key);
  return keys.map((k) => map.get(k) ?? []);
};

/** Um conjunto por requisicao: agrupa as leituras aninhadas e nunca guarda dado de um cliente para outro. */
export function createLoaders(db: Database) {
  const c = db.client;
  const list = <T>(ids: readonly T[]) => [...ids];
  return {
    messages: new DataLoader(async (ids: readonly string[]) => byKey(ids, await c.message.findMany({ where: { id: { in: list(ids) } } }), (r) => r.id)),
    destinations: new DataLoader(async (ids: readonly string[]) => byKey(ids, await c.destination.findMany({ where: { id: { in: list(ids) } }, select: { id: true, name: true } }), (r) => r.id)),
    deliveriesByMessage: new DataLoader(async (ids: readonly string[]): Promise<DeliveryRow[][]> =>
      grouped(ids, await c.delivery.findMany({ where: { messageId: { in: list(ids) } }, orderBy: { id: 'asc' } }), (r) => r.messageId),
    ),
    attempts: new DataLoader(async (ids: readonly string[]) =>
      grouped(ids, await c.deliveryAttempt.findMany({ where: { deliveryId: { in: list(ids) } }, orderBy: { id: 'asc' } }), (r) => r.deliveryId),
    ),
    subscriptions: new DataLoader(async (ids: readonly string[]) =>
      grouped(
        ids,
        (await c.subscription.findMany({ where: { destinationId: { in: list(ids) } }, include: { eventType: { select: { name: true, version: true } } }, orderBy: { id: 'asc' } })).map((s) => ({
          id: s.id,
          destinationId: s.destinationId,
          active: s.active,
          eventType: s.eventType.name,
          version: s.eventType.version,
        })),
        (r) => r.destinationId,
      ),
    ),
    queueSizes: new DataLoader(async (ids: readonly string[]) => {
      const rows = await c.delivery.groupBy({ by: ['streamId'], where: { streamId: { in: list(ids) }, status: 'WAITING' }, _count: true });
      return byKey(ids, rows, (r) => r.streamId!).map((r) => r?._count ?? 0);
    }),
  };
}
export type Loaders = ReturnType<typeof createLoaders>;
