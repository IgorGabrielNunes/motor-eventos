import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { sleep } from '../async.js';

export type Tx = Prisma.TransactionClient;
export { Prisma };

const DEADLOCK_OR_SERIALIZATION = new Set(['40P01', '40001']);

/** Codigo SQLSTATE do Postgres, venha ele do Prisma Client ou de $queryRaw. */
export function sqlState(err: unknown): string | undefined {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return undefined;
  if (err.code === 'P2034') return '40001';
  const meta = err.meta as { driverAdapterError?: { cause?: { originalCode?: string } }; code?: string } | undefined;
  return meta?.driverAdapterError?.cause?.originalCode ?? meta?.code;
}

export function isUniqueViolation(err: unknown): boolean {
  return (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') || sqlState(err) === '23505';
}

export class Database {
  readonly client: PrismaClient;

  constructor(url: string, poolMax: number) {
    this.client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url, max: poolMax, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 30_000 }),
    });
  }

  /**
   * READ COMMITTED: cada comando apos um lock enxerga o que foi confirmado antes dele, e a promocao da
   * proxima entrega depende disso. Repete em deadlock/serializacao; `fn` nao pode ter efeito externo.
   */
  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.client.$transaction(fn, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 30_000 });
      } catch (err) {
        if (attempt >= 5 || !DEADLOCK_OR_SERIALIZATION.has(sqlState(err) ?? '')) throw err;
        await sleep(Math.random() * 25 * 2 ** attempt);
      }
    }
  }

  async ping(): Promise<void> {
    await this.client.$queryRaw`SELECT 1`;
  }

  async close(): Promise<void> {
    await this.client.$disconnect();
  }
}
