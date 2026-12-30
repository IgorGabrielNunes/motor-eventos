import { ConsumerStatus, type AsyncMessage, type Connection, type Consumer } from 'rabbitmq-client';
import type { Logger } from '../logger.js';

/** Consumidor de uma fila cujo prefetch muda em execucao; 0 suspende. Fechar espera as mensagens em andamento. */
export class AdjustableConsumer {
  private consumer: Consumer | null = null;
  private prefetch = 0;
  private resizing: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly connection: Connection,
    private readonly queue: string,
    private readonly label: string,
    private readonly handle: (message: AsyncMessage, suspend: () => void) => Promise<ConsumerStatus>,
    private readonly logger: Logger,
  ) {}

  /** Fora do laco de quem chama: fechar espera o que esta em voo, e uma fila lenta nao pode atrasar as demais. */
  adjust(prefetch: number): void {
    if (this.closed || this.prefetch === prefetch || this.resizing) return;
    this.resizing = this.resize(prefetch).finally(() => (this.resizing = null));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.resizing;
    await this.consumer?.close();
  }

  private async resize(prefetch: number): Promise<void> {
    try {
      const previous = this.consumer;
      this.consumer = null;
      this.prefetch = prefetch;
      await previous?.close();
      if (prefetch > 0 && !this.closed) this.consumer = this.consume(prefetch);
      this.logger.info({ queue: this.label, prefetch }, prefetch ? 'consumindo fila' : 'consumo da fila suspenso');
    } catch (err) {
      this.prefetch = -1; // forca nova avaliacao no proximo ciclo
      this.logger.error({ err, queue: this.label }, 'falha ao ajustar consumidor');
    }
  }

  private consume(prefetch: number): Consumer {
    // concurrency = prefetch: mensagem em buffer sem handler contaria tentativa ao fechar o canal.
    const consumer = this.connection.createConsumer({ queue: this.queue, queueOptions: { passive: true }, qos: { prefetchCount: prefetch }, concurrency: prefetch }, (message) => {
      if (this.closed || this.consumer !== consumer) return Promise.resolve(ConsumerStatus.NACK);
      return this.handle(message, () => this.adjust(0));
    });
    consumer.on('error', (err: { code?: string }) => {
      // Cadastro recente: o relay ainda nao declarou a fila. O cliente tenta de novo sozinho.
      if (err.code === 'NOT_FOUND') this.logger.debug({ queue: this.queue }, 'fila ainda nao existe');
      else this.logger.warn({ err, queue: this.queue }, 'consumidor com erro; o cliente reconecta');
    });
    return consumer;
  }
}
