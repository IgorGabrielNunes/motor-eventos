import { loadEnv, type Env } from '../config/env.js';
import { Database } from '../shared/db/database.js';

/** Comandos administrativos executados dentro da imagem (docker compose run / kubectl exec). */
export async function runCli(main: (ctx: { env: Env; db: Database }) => Promise<void>): Promise<void> {
  let db: Database | undefined;
  try {
    const env = loadEnv('cli');
    db = new Database(env.DATABASE_URL, 2);
    await main({ env, db });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  } finally {
    await db?.close();
  }
}
