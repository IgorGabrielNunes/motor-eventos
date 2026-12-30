import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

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
  readonly deliveryAttempts: Counter<'destination' | 'outcome'>;
  readonly deliveriesDead: Counter<'destination'>;
  readonly deliveryDuration: Histogram<'destination'>;
  readonly deliveryLatency: Histogram<'destination'>;
  readonly circuitState: Gauge<'destination'>;
  readonly circuitOpened: Counter<'destination'>;

  constructor(registry: Registry) {
    const registers = [registry];
    this.eventsAccepted = new Counter({ name: 'motor_events_accepted_total', help: 'Eventos aceitos', labelNames: ['result'], registers });
    this.eventsRejected = new Counter({ name: 'motor_events_rejected_total', help: 'Eventos recusados', labelNames: ['reason'], registers });
    this.outboxPublished = new Counter({ name: 'motor_outbox_published_total', help: 'Itens do outbox por resultado da publicacao', labelNames: ['result'], registers });
    this.outboxUnroutable = new Counter({ name: 'motor_outbox_unroutable_total', help: 'Mensagens devolvidas pelo broker por falta de fila', registers });
    this.deliveryAttempts = new Counter({ name: 'motor_delivery_attempts_total', help: 'Tentativas de entrega por resultado', labelNames: ['destination', 'outcome'], registers });
    this.deliveriesDead = new Counter({ name: 'motor_deliveries_dead_total', help: 'Entregas que viraram DEAD', labelNames: ['destination'], registers });
    this.deliveryDuration = new Histogram({ name: 'motor_delivery_duration_seconds', help: 'Duracao da chamada ao destino', labelNames: ['destination'], buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30], registers });
    this.deliveryLatency = new Histogram({ name: 'motor_delivery_latency_seconds', help: 'Do aceite na API ate a entrega', labelNames: ['destination'], buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60, 300, 1800, 7200], registers });
    this.circuitState = new Gauge({ name: 'motor_circuit_state', help: '0 fechado, 1 meio aberto, 2 aberto', labelNames: ['destination'], registers });
    this.circuitOpened = new Counter({ name: 'motor_circuit_opened_total', help: 'Aberturas de circuito', labelNames: ['destination'], registers });
  }
}
