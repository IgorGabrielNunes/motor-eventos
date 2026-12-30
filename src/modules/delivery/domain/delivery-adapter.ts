import type { AttemptResult } from './delivery.js';

export type DeliveryTarget = { id: string; url: string; timeoutMs: number; secrets: string[] };
export type DeliveryRequest = {
  deliveryId: string;
  messageId: string;
  orderingKey: string | null;
  sequence: string | null;
  attempt: number;
  event: Record<string, unknown>;
  traceparent: string | null;
};

/**
 * Ponto de extensao da Parte 2 (entrega em bancos). Contrato: nunca lanca; erro vira AttemptResult.
 * `deliveryId` e estavel entre tentativas e serve de chave de idempotencia no destino.
 */
export interface DeliveryAdapter {
  deliver(target: DeliveryTarget, request: DeliveryRequest): Promise<AttemptResult>;
}
