import type { Connection } from 'rabbitmq-client';
import { DLQ_DELIVERIES, DLQ_JOBS, DLX_DELIVERIES, DLX_JOBS, EXCHANGE_DELIVERIES, EXCHANGE_JOBS, exchangeFor } from '../../../shared/broker/names.js';

/** So o tipo: argumento de fila e imutavel, entao limites, DLX e retry ficam em policy (infra/rabbitmq). */
const QUORUM = { durable: true, arguments: { 'x-queue-type': 'quorum' } } as const;

/** Declara a topologia sob demanda. Apenas o relay tem permissao de `configure` no broker. */
export class Topology {
  private declared = new Set<string>();
  private base: Promise<void> | undefined;

  constructor(private readonly connection: Connection) {
    // Broker reiniciado sem volume perde tudo: declara de novo a cada conexao.
    connection.on('connection', () => this.reset());
  }

  private reset(): void {
    this.declared = new Set();
    this.base = undefined;
  }

  private async declareBase(): Promise<void> {
    for (const exchange of [EXCHANGE_DELIVERIES, EXCHANGE_JOBS]) await this.connection.exchangeDeclare({ exchange, type: 'direct', durable: true });
    for (const [exchange, queue] of [[DLX_DELIVERIES, DLQ_DELIVERIES], [DLX_JOBS, DLQ_JOBS]] as const) {
      await this.connection.exchangeDeclare({ exchange, type: 'fanout', durable: true });
      await this.connection.queueDeclare({ queue, ...QUORUM });
      await this.connection.queueBind({ queue, exchange });
    }
  }

  async ensureQueue(queue: string): Promise<void> {
    this.base ??= this.declareBase().catch((err: unknown) => {
      this.base = undefined;
      throw err;
    });
    await this.base;
    if (this.declared.has(queue)) return;
    await this.connection.queueDeclare({ queue, ...QUORUM });
    await this.connection.queueBind({ queue, exchange: exchangeFor(queue), routingKey: queue });
    this.declared.add(queue);
  }

  /** Fila que se provou inexistente (basic.return): a proxima publicacao declara de novo. */
  forget(queue: string): void {
    this.declared.delete(queue);
  }
}
