import { Prisma, type Database, type Tx } from '../../../shared/db/database.js';
import { newId } from '../../../shared/ids.js';
import { createDeliveries, resolveRoutes } from '../../delivery/infra/fan-out.js';
import { orderingKeyOf, type CloudEvent } from '../domain/event.js';

export type NewMessage = { clientId: string; idempotencyKey: string; payloadHash: string; eventTypeId: string; event: CloudEvent; traceparent: string | null };
export type StoredMessage = { id: string; eventId: string; payloadHash: string; status: 'ROUTED' | 'UNROUTED'; deliveryCount: number; createdAt: Date };

const COLUMNS = Prisma.sql`id, envelope->>'id' AS "eventId", payload_hash AS "payloadHash", status, delivery_count AS "deliveryCount", created_at AS "createdAt"`;

export class MessageStore {
  /** So acertos: a versao publicada e imutavel, entao a entrada nunca envelhece. */
  private readonly eventTypes = new Map<string, { id: string; schema: object }>();

  constructor(private readonly db: Database) {}

  async findEventType(name: string, version: string): Promise<{ id: string; schema: object } | null> {
    const key = `${name}@${version}`;
    const cached = this.eventTypes.get(key);
    if (cached) return cached;
    const row = await this.db.client.eventType.findUnique({ where: { name_version: { name, version } } });
    if (!row) return null;
    const entry = { id: row.id, schema: row.schema as object };
    this.eventTypes.set(key, entry);
    return entry;
  }

  /**
   * A corrida entre requisicoes iguais e resolvida pela constraint: ON CONFLICT espera a transacao
   * concorrente terminar, e quem perdeu le a linha ja confirmada. Mensagem, entregas e outbox sao
   * confirmados juntos.
   */
  save(input: NewMessage): Promise<{ message: StoredMessage; created: boolean }> {
    return this.db.tx((tx) => this.saveIn(tx, input));
  }

  /** Para eventos do proprio motor, publicados na transacao do fato que relatam. */
  async saveIn(tx: Tx, input: NewMessage): Promise<{ message: StoredMessage; created: boolean }> {
    const { data, ...envelope } = input.event;    const id = newId();
    const routes = await resolveRoutes(tx, input.eventTypeId, orderingKeyOf(input.event));
    const inserted = await tx.$queryRaw<StoredMessage[]>`
      INSERT INTO messages (id, client_id, idempotency_key, payload_hash, event_type_id, type, data_version, source, subject, partition_key, envelope, data, status, delivery_count, traceparent)
      VALUES (${id}::uuid, ${input.clientId}::uuid, ${input.idempotencyKey}, ${input.payloadHash}, ${input.eventTypeId}::uuid, ${envelope.type}, ${envelope.dataversion},
              ${envelope.source}, ${envelope.subject ?? null}, ${envelope.partitionkey ?? null}, ${JSON.stringify(envelope)}::jsonb, ${JSON.stringify(data)}::jsonb,
              ${routes.length ? 'ROUTED' : 'UNROUTED'}, ${routes.length}::int, ${input.traceparent})
      ON CONFLICT (client_id, idempotency_key) DO NOTHING
      RETURNING ${COLUMNS}`;
    if (inserted[0]) {
      await createDeliveries(tx, { id, traceparent: input.traceparent }, routes);
      return { message: inserted[0], created: true };
    }
    const existing = await tx.$queryRaw<StoredMessage[]>`
      SELECT ${COLUMNS} FROM messages WHERE client_id = ${input.clientId}::uuid AND idempotency_key = ${input.idempotencyKey}`;
    return { message: existing[0]!, created: false };
  }
}
