import { AppError, badRequest, conflict, forbidden, toProblem, unprocessable, type Problem } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import { canPublish, canUseSource, type Principal } from '../auth/domain/principal.js';
import type { SchemaValidator } from '../catalog/schema-validator.js';
import type { Metrics } from '../observability/metrics.js';
import { BatchSequence } from './domain/batch.js';
import { eventSchema, hashOf, hasUnstorableText, idempotencyKeySchema, MAX_EVENT_BYTES, type CloudEvent } from './domain/event.js';
import type { MessageStore, StoredMessage } from './infra/message-store.js';

export type Accepted = { messageId: string; eventId: string; status: 'ROUTED' | 'UNROUTED'; deliveries: number; acceptedAt: string };
export type PublishResult = { accepted: Accepted; replayed: boolean };
export type BatchResult = ({ index: number; statusCode: 202; replayed: boolean } & Accepted) | { index: number; statusCode: number; error: Problem };

const toAccepted = (m: StoredMessage): Accepted => ({ messageId: m.id, eventId: m.eventId, status: m.status, deliveries: m.deliveryCount, acceptedAt: m.createdAt.toISOString() });

/** Caso de uso unico de publicacao: REST, lote e GraphQL passam por aqui. */
export class PublishEvent {
  constructor(
    private readonly store: MessageStore,
    private readonly schemas: SchemaValidator,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly traceparent: () => string | null,
  ) {}

  async execute(principal: Principal, idempotencyKey: unknown, raw: unknown): Promise<PublishResult> {
    try {
      const result = await this.publish(principal, idempotencyKey, raw);
      this.metrics.eventsAccepted.inc({ result: result.replayed ? 'repetido' : result.accepted.status === 'UNROUTED' ? 'sem_rota' : 'aceito' });
      return result;
    } catch (err) {
      this.metrics.eventsRejected.inc({ reason: err instanceof AppError ? err.code : 'erro-interno' });
      throw err;
    }
  }

  private async publish(principal: Principal, rawKey: unknown, raw: unknown): Promise<PublishResult> {
    const key = idempotencyKeySchema.safeParse(rawKey);
    if (!key.success) throw badRequest('Idempotency-Key obrigatoria: de 1 a 255 caracteres ASCII visiveis, sem espaco');
    const event = this.parse(raw);

    if (!canUseSource(principal, event.source)) throw forbidden(`Cliente nao pode publicar com source ${event.source}`);
    if (!canPublish(principal, event.type)) throw forbidden(`Cliente nao pode publicar o tipo ${event.type}`);
    const eventType = await this.store.findEventType(event.type, event.dataversion);
    if (!eventType) throw unprocessable('tipo-desconhecido', `Tipo ${event.type} versao ${event.dataversion} nao cadastrado`);
    const issues = this.schemas.validate(eventType.id, eventType.schema, event.data);
    if (issues.length) throw unprocessable('contrato-violado', 'data nao atende ao contrato do evento', { errors: issues });

    const payloadHash = hashOf(event);
    const { message, created } = await this.store.save({
      clientId: principal.clientId,
      idempotencyKey: key.data,
      payloadHash,
      eventTypeId: eventType.id,
      event,
      traceparent: this.traceparent(),
    });
    if (!created && message.payloadHash !== payloadHash) throw conflict('idempotencia-conflitante', 'Idempotency-Key ja usada com outro conteudo', { messageId: message.id });
    this.logger.info({ messageId: message.id, type: event.type, status: message.status, deliveries: message.deliveryCount, replayed: !created }, 'evento aceito');
    return { accepted: toAccepted(message), replayed: !created };
  }

  private parse(raw: unknown): CloudEvent {
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success) throw badRequest('Envelope invalido', { errors: parsed.error.issues.map((i) => ({ path: `/${i.path.join('/')}`, message: i.message })) });
    const json = JSON.stringify(parsed.data);
    if (Buffer.byteLength(json) > MAX_EVENT_BYTES) throw new AppError(413, 'conteudo-muito-grande', 'Conteudo acima do limite', 'Limite de 256 KB por evento');
    if (hasUnstorableText(json)) throw unprocessable('texto-invalido', 'O evento contem caractere NUL ou Unicode invalido');
    return parsed.data;
  }

  /** Em ordem e uma transacao por item: a posicao no array e a ordem de aceite. */
  async batch(principal: Principal, items: { idempotencyKey?: unknown; event?: unknown }[]): Promise<BatchResult[]> {
    const sequence = new BatchSequence();
    const results: BatchResult[] = [];
    for (const [index, item] of items.entries()) {
      if (sequence.isBlocked(item.event)) {
        this.metrics.eventsRejected.inc({ reason: 'item-anterior-falhou' });
        const skipped = new AppError(424, 'item-anterior-falhou', 'Dependencia falhou', 'Um item anterior com a mesma chave de ordem foi recusado');
        results.push({ index, statusCode: skipped.status, error: toProblem(skipped) });
        continue;
      }
      try {
        const { accepted, replayed } = await this.execute(principal, item.idempotencyKey, item.event);
        results.push({ index, statusCode: 202, replayed, ...accepted });
      } catch (err) {
        sequence.recordFailure(item.event);
        if (!(err instanceof AppError)) this.logger.error({ err, index }, 'falha interna em item de lote');
        const known = err instanceof AppError ? err : new AppError(500, 'erro-interno', 'Erro interno');
        results.push({ index, statusCode: known.status, error: toProblem(known) });
      }
    }
    return results;
  }
}
