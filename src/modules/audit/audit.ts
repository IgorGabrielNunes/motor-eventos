import { newId } from '../../shared/ids.js';
import { Prisma, type Tx } from '../../shared/db/database.js';

export type AuditEntry = { actor: string; action: string; targetType: string; targetId: string; before?: object | null; after?: object | null };

/** Barreira final: nenhum campo com nome de segredo entra na trilha, venha de onde vier. */
export function withoutSecrets(value: object): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value, (key, v: unknown) => (/secret|token|password|pepper/i.test(key) ? undefined : v))) as Prisma.InputJsonValue;
}

/** Recebe a transacao da mudanca: ou a alteracao e a trilha existem, ou nenhuma das duas. */
export async function audit(tx: Tx, entry: AuditEntry): Promise<void> {
  const { before, after, ...rest } = entry;
  await tx.auditLog.create({
    data: { id: newId(), ...rest, before: before ? withoutSecrets(before) : Prisma.DbNull, after: after ? withoutSecrets(after) : Prisma.DbNull },
  });
}
