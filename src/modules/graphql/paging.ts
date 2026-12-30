import { badRequest } from '../../shared/errors.js';
import { isUuid } from '../../shared/ids.js';
import { MAX_PAGE } from './limits.js';

export type PageArgs = { first?: number | null; after?: string | null };
export type Connection<T> = { nodes: T[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } };

/** Cursor = ultimo id lido. UUIDv7 segue o tempo de criacao, entao a pagina nao desliza quando chegam itens novos. */
export async function paginate<T extends { id: string }>(args: PageArgs, find: (take: number, before: string | undefined) => Promise<T[]>): Promise<Connection<T>> {
  const first = args.first ?? 20;
  if (first < 1 || first > MAX_PAGE) throw badRequest(`first deve ficar entre 1 e ${MAX_PAGE}`);
  let before: string | undefined;
  if (args.after) {
    before = Buffer.from(args.after, 'base64url').toString();
    if (!isUuid(before)) throw badRequest('after invalido');
  }
  const rows = await find(first + 1, before);
  const nodes = rows.slice(0, first);
  const last = nodes.at(-1);
  return { nodes, pageInfo: { endCursor: last ? Buffer.from(last.id).toString('base64url') : null, hasNextPage: rows.length > first } };
}

/** Id malformado equivale a inexistente; sem isto o Postgres recusaria o cast com erro interno. */
export const validIds = (...ids: (string | null | undefined)[]): boolean => ids.every((id) => id == null || isUuid(id));
export const nullToUndefined = <T extends object>(input: T): { [K in keyof T]: Exclude<T[K], null> } =>
  Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null)) as { [K in keyof T]: Exclude<T[K], null> };
