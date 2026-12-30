import { collectDefaultMetrics, Counter, Registry } from 'prom-client';

export function createRegistry(service: string): Registry {
  const registry = new Registry();
  registry.setDefaultLabels({ service });
  collectDefaultMetrics({ register: registry });
  return registry;
}

/** Metricas de negocio. Labels sempre de baixa cardinalidade: nunca messageId, deliveryId ou chave de ordem. */
export class Metrics {
  readonly eventsAccepted: Counter<'result'>;
  readonly eventsRejected: Counter<'reason'>;

  readonly outboxPublished: Counter<'result'>;
  readonly outboxUnroutable: Counter;

  constructor(registry: Registry) {
    const registers = [registry];
    this.eventsAccepted = new Counter({ name: 'motor_events_accepted_total', help: 'Eventos aceitos', labelNames: ['result'], registers });
    this.eventsRejected = new Counter({ name: 'motor_events_rejected_total', help: 'Eventos recusados', labelNames: ['reason'], registers });
    this.outboxPublished = new Counter({ name: 'motor_outbox_published_total', help: 'Itens do outbox por resultado da publicacao', labelNames: ['result'], registers });
    this.outboxUnroutable = new Counter({ name: 'motor_outbox_unroutable_total', help: 'Mensagens devolvidas pelo broker por falta de fila', registers });
  }
}
