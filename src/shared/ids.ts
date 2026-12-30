import { randomUUIDv7 } from 'node:crypto';

/** UUIDv7: ordenado por tempo, mantem os indices B-tree compactos. */
export const newId = (): string => randomUUIDv7();
export const isUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
