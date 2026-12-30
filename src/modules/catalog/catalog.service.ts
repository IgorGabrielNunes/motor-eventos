import { z } from 'zod';
import { AppError, badRequest, conflict, notFound, unprocessable } from '../../shared/errors.js';
import type { ClientSecrets} from '../../shared/crypto/client-secret.js';
import { generateWebhookSecret, isWebhookSecret } from '../../shared/crypto/client-secret.js';
import type { SecretBox } from '../../shared/crypto/secret-box.js';
import type { Prisma} from '../../shared/db/database.js';
import { isUniqueViolation, type Database, type Tx } from '../../shared/db/database.js';
import type { EgressPolicy } from '../../shared/egress/policy.js';
import { newId } from '../../shared/ids.js';
import { audit } from '../audit/audit.js';
import { SCOPES } from '../auth/domain/principal.js';
import type { SchemaValidator } from './schema-validator.js';

export const NAME = z.string().regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/, 'use minusculas, numeros, ponto, hifen ou sublinhado').max(120);
const pattern = z.string().regex(/^(\*|[a-z0-9]+(?:[._-][a-z0-9]+)*(\.\*)?)$/, 'use um nome, prefixo.* ou *');

const eventTypeInput = z.object({
  name: NAME.refine((n) => !n.startsWith('motor.'), 'prefixo motor. e reservado'),
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/),
  schema: z.record(z.string(), z.unknown()),
});
const destinationFields = {
  url: z.string().max(2048),
  timeoutMs: z.number().int().min(100).max(120_000),
  concurrency: z.number().int().min(1).max(200),
  orderingMode: z.enum(['BY_KEY', 'STRICT', 'UNORDERED']),
  onDead: z.enum(['BLOCK', 'SKIP']),
};
const createDestinationInput = z.object({
  name: NAME,
  url: destinationFields.url,
  timeoutMs: destinationFields.timeoutMs.default(15_000),
  concurrency: destinationFields.concurrency.default(5),
  orderingMode: destinationFields.orderingMode.default('BY_KEY'),
  onDead: destinationFields.onDead.default('BLOCK'),
  /** Secret combinado previamente com o destino; por padrao o motor gera um. */
  secret: z.string().refine(isWebhookSecret, 'formato whsec_<base64>').optional(),
});
const updateDestinationInput = z.object(destinationFields).partial().extend({ rotateSecret: z.boolean().optional() });
const createClientInput = z.object({
  name: NAME,
  scopes: z.array(z.enum(SCOPES)).min(1),
  eventTypes: z.array(pattern).default([]),
  sources: z.array(z.string().min(1).max(200)).default([]),
  jobDefinitions: z.array(pattern).default([]),
});

export type CreateDestinationInput = z.input<typeof createDestinationInput>;
export type UpdateDestinationInput = z.input<typeof updateDestinationInput>;
export type CreateClientInput = z.input<typeof createClientInput>;
export type EventTypeInput = z.input<typeof eventTypeInput>;

export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw badRequest('Campos invalidos', { errors: parsed.error.issues.map((i) => ({ path: `/${i.path.join('/')}`, message: i.message })) });
  return parsed.data;
}

const destinationContext = (id: string) => `destination:${id}`;

/** Cadastros administrativos. Toda alteracao grava auditoria na mesma transacao. */
export class CatalogService {
  constructor(
    private readonly db: Database,
    private readonly deps: { schemas: SchemaValidator; egress: EgressPolicy; box: SecretBox; secrets: ClientSecrets; rotationOverlapHours: number },
  ) {}

  private async write<T>(duplicate: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.tx(fn);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('ja-existe', duplicate);
      throw err;
    }
  }

  async registerEventType(actor: string, raw: EventTypeInput) {
    const input = parseInput(eventTypeInput, raw);
    const problem = this.deps.schemas.schemaProblem(input.schema);
    if (problem) throw unprocessable('schema-invalido', `JSON Schema invalido: ${problem}`);
    return this.write('Versao ja publicada; publique uma nova versao', async (tx) => {
      const row = await tx.eventType.create({ data: { id: newId(), ...input, schema: input.schema as Prisma.InputJsonValue } });
      await audit(tx, { actor, action: 'eventType.register', targetType: 'eventType', targetId: row.id, after: row });
      return row;
    });
  }

  private assertUrl(url: string): void {
    const problem = this.deps.egress.urlProblem(url);
    if (problem) throw unprocessable('destino-nao-permitido', problem);
  }

  async createDestination(actor: string, raw: CreateDestinationInput) {
    const { secret: given, ...input } = parseInput(createDestinationInput, raw);
    this.assertUrl(input.url);
    const id = newId();
    const secret = given ?? generateWebhookSecret();
    const destination = await this.write('Ja existe destino com este nome', async (tx) => {
      const row = await tx.destination.create({ data: { id, ...input, secretEnc: this.deps.box.encrypt(secret, destinationContext(id)) } });
      await audit(tx, { actor, action: 'destination.create', targetType: 'destination', targetId: id, after: row });
      return row;
    });
    return { destination, secret };
  }

  async updateDestination(actor: string, id: string, raw: UpdateDestinationInput) {
    const { rotateSecret, ...changes } = parseInput(updateDestinationInput, raw);
    if (changes.url) this.assertUrl(changes.url);
    const secret = rotateSecret ? generateWebhookSecret() : undefined;
    const destination = await this.db.tx(async (tx) => {
      const before = await this.lockDestination(tx, id);
      if (changes.orderingMode && changes.orderingMode !== before.orderingMode) await this.assertDrained(tx, id);
      const after = await tx.destination.update({
        where: { id },
        data: {
          ...changes,
          ...(secret
            ? { secretEnc: this.deps.box.encrypt(secret, destinationContext(id)), prevSecretEnc: before.secretEnc, prevSecretExpiresAt: this.overlapEnd() }
            : {}),
        },
      });
      await audit(tx, { actor, action: secret ? 'destination.rotate' : 'destination.update', targetType: 'destination', targetId: id, before, after });
      return after;
    });
    return { destination, secret };
  }

  /** FOR UPDATE conflita com o FOR KEY SHARE da ingestao: nenhuma mensagem nova usa o modo antigo depois da troca. */
  private async lockDestination(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM destinations WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await tx.destination.findUnique({ where: { id } });
    if (!row) throw notFound('Destino');
    return row;
  }

  /** Entregas numeradas em um modo nao podem conviver com outro: haveria duas filas para o mesmo destino. */
  private async assertDrained(tx: Tx, id: string): Promise<void> {
    const [row] = await tx.$queryRaw<{ pending: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM deliveries WHERE destination_id = ${id}::uuid AND status IN ('WAITING', 'PENDING', 'QUEUED', 'DELIVERING', 'RETRYING'))
          OR EXISTS (SELECT 1 FROM streams WHERE destination_id = ${id}::uuid AND in_flight_delivery_id IS NOT NULL) AS pending`;
    if (row!.pending) throw conflict('destino-com-pendencias', 'orderingMode so muda sem entregas pendentes nem streams bloqueados');
  }

  async setDestinationStatus(actor: string, id: string, status: 'ACTIVE' | 'PAUSED') {
    return this.db.tx(async (tx) => {
      const before = await this.lockDestination(tx, id);
      if (before.status === status) return before;
      const after = await tx.destination.update({ where: { id }, data: { status } });
      await audit(tx, { actor, action: status === 'PAUSED' ? 'destination.pause' : 'destination.resume', targetType: 'destination', targetId: id, before, after });
      return after;
    });
  }

  async createSubscription(actor: string, input: { eventType: string; version: string; destinationId: string }) {
    return this.write('Assinatura ja existe', async (tx) => {
      const eventType = await tx.eventType.findUnique({ where: { name_version: { name: input.eventType, version: input.version } } });
      if (!eventType) throw notFound('Tipo de evento');
      const destination = await tx.destination.findUnique({ where: { id: input.destinationId } });
      if (!destination) throw notFound('Destino');
      const row = await tx.subscription.create({ data: { id: newId(), eventTypeId: eventType.id, destinationId: destination.id } });
      await audit(tx, { actor, action: 'subscription.create', targetType: 'subscription', targetId: row.id, after: row });
      return row;
    });
  }

  /** O secret sai em claro somente aqui e em rotateClientSecret. */
  async createClient(actor: string, raw: CreateClientInput, given?: { id: string; secret: string }) {
    const input = parseInput(createClientInput, raw);
    const secret = given?.secret ?? this.deps.secrets.generate();
    const client = await this.write('Ja existe cliente com este nome', async (tx) => {
      const row = await tx.client.create({ data: { id: given?.id ?? newId(), ...input, secretHash: this.deps.secrets.hash(secret) } });
      await audit(tx, { actor, action: 'client.create', targetType: 'client', targetId: row.id, after: row });
      return row;
    });
    return { client, secret };
  }

  async rotateClientSecret(actor: string, id: string) {
    const secret = this.deps.secrets.generate();
    const client = await this.db.tx(async (tx) => {
      const before = await this.lockClient(tx, id);
      const after = await tx.client.update({
        where: { id },
        data: { secretHash: this.deps.secrets.hash(secret), prevSecretHash: before.secretHash, prevSecretExpiresAt: this.overlapEnd() },
      });
      await audit(tx, { actor, action: 'client.rotate', targetType: 'client', targetId: id, before, after });
      return after;
    });
    return { client, secret };
  }

  async disableClient(actor: string, id: string) {
    return this.db.tx(async (tx) => {
      const before = await this.lockClient(tx, id);
      const after = await tx.client.update({ where: { id }, data: { status: 'DISABLED' } });
      await audit(tx, { actor, action: 'client.disable', targetType: 'client', targetId: id, before, after });
      return after;
    });
  }

  private async lockClient(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM clients WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await tx.client.findUnique({ where: { id } });
    if (!row) throw notFound('Cliente');
    if (row.status === 'SYSTEM') throw new AppError(403, 'acesso-negado', 'Acesso negado', 'Cliente interno do motor');
    return row;
  }

  private overlapEnd(): Date {
    return new Date(Date.now() + this.deps.rotationOverlapHours * 3_600_000);
  }
}

/** Secrets validos para assinar agora: o atual e, durante a rotacao, tambem o anterior. */
export function activeSecrets(box: SecretBox, d: { id: string; secretEnc: string; prevSecretEnc: string | null; prevSecretExpiresAt: Date | null }): string[] {
  const out = [box.decrypt(d.secretEnc, destinationContext(d.id))];
  if (d.prevSecretEnc && d.prevSecretExpiresAt && d.prevSecretExpiresAt > new Date()) out.push(box.decrypt(d.prevSecretEnc, destinationContext(d.id)));
  return out;
}
