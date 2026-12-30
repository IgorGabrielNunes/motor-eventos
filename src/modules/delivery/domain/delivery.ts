import type { AttemptOutcome } from '../../../shared/egress/outcome.js';

export const DELIVERY_STATUSES = ['WAITING', 'PENDING', 'QUEUED', 'DELIVERING', 'DELIVERED', 'RETRYING', 'DEAD', 'CANCELLED', 'SKIPPED'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export type OrderingMode = 'BY_KEY' | 'STRICT' | 'UNORDERED';
export type OnDead = 'BLOCK' | 'SKIP';

/** Nada mais acontece com a entrega sem acao de um operador. */
export const FINAL_STATUSES: readonly DeliveryStatus[] = ['DELIVERED', 'DEAD', 'CANCELLED', 'SKIPPED'];

export const STRICT_KEY = '*';

/** Chave do stream; null = sem ordem; undefined = destino exige chave e o evento nao trouxe. */
export function streamKeyFor(mode: OrderingMode, orderingKey: string | null): string | null | undefined {
  if (mode === 'UNORDERED') return null;
  if (mode === 'STRICT') return STRICT_KEY;
  return orderingKey ?? undefined;
}

export type { AttemptOutcome };
export type AttemptResult = { outcome: AttemptOutcome; startedAt: Date; durationMs: number; httpStatus?: number; error?: string; responseSnippet?: string };

export const statusAfter = (outcome: AttemptOutcome): DeliveryStatus => (outcome === 'SUCCESS' ? 'DELIVERED' : outcome === 'TEMPORARY' ? 'RETRYING' : 'DEAD');

/** O que fazer com o stream quando a entrega que o ocupa termina. */
export function streamActionAfter(status: DeliveryStatus, onDead: OnDead): 'advance' | 'advance-with-gap' | 'block' | 'none' {
  switch (status) {
    case 'DELIVERED':
      return 'advance';
    case 'CANCELLED':
    case 'SKIPPED':
      return 'advance-with-gap';
    case 'DEAD':
      return onDead === 'SKIP' ? 'advance-with-gap' : 'block';
    default:
      return 'none';
  }
}
