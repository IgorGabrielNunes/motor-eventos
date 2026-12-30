import { createHash } from 'node:crypto';
import { z } from 'zod';

export const MAX_EVENT_BYTES = 256 * 1024;
export const MAX_BATCH_ITEMS = 100;

const text = (max: number) => z.string().min(1).max(max);

/** CloudEvents 1.0. Extensoes sao aceitas e repassadas: a especificacao manda preserva-las. */
export const eventSchema = z
  .object({
    specversion: z.literal('1.0'),
    id: text(255),
    type: text(120),
    dataversion: text(32),
    source: text(200),
    subject: text(255).optional(),
    partitionkey: text(255).optional(),
    time: z.iso.datetime({ offset: true }).optional(),
    datacontenttype: z.literal('application/json').optional(),
    dataschema: text(500).optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .catchall(z.union([z.string().max(1024), z.number(), z.boolean()]))
  .superRefine((event, ctx) => {
    for (const key of Object.keys(event)) {
      if (!/^[a-z0-9]{1,20}$/.test(key)) ctx.addIssue({ code: 'custom', path: [key], message: 'atributo CloudEvents usa so minusculas e numeros, ate 20 caracteres' });
    }
  });

export type CloudEvent = z.output<typeof eventSchema>;

export const idempotencyKeySchema = z.string().regex(/^[\x21-\x7e]{1,255}$/, 'de 1 a 255 caracteres ASCII visiveis, sem espaco');

export const orderingKeyOf = (event: Pick<CloudEvent, 'partitionkey' | 'subject'>): string | null => event.partitionkey ?? event.subject ?? null;

/** JSON com chaves ordenadas: a mesma informacao em outra ordem e o mesmo evento. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const hashOf = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Validos em JSON, mas recusados pelo jsonb: NUL e metade de par surrogate. */
export const hasUnstorableText = (json: string): boolean => /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i.test(json);
