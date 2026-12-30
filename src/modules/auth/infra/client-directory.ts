import type { ClientSecrets } from '../../../shared/crypto/client-secret.js';
import type { Database } from '../../../shared/db/database.js';
import { isUuid } from '../../../shared/ids.js';
import type { Principal } from '../domain/principal.js';

type CachedClient = { principal: Principal | null; expiresAt: number };

/** Cadastro de clientes. O cache curto limita em quanto tempo um bloqueio passa a valer (exigencia: ate 30 s). */
export class ClientDirectory {
  private readonly cache = new Map<string, CachedClient>();
  private readonly decoyHash: string;

  constructor(
    private readonly db: Database,
    private readonly secrets: ClientSecrets,
    private readonly ttlMs: number,
  ) {
    this.decoyHash = secrets.hash('cliente-inexistente');
  }

  /** Principal com os escopos ATUAIS do cadastro, ou null se inexistente ou bloqueado. */
  async find(clientId: string): Promise<Principal | null> {
    const cached = this.cache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.principal;
    const principal = await this.load(clientId);
    if (this.cache.size > 10_000) this.cache.clear();
    this.cache.set(clientId, { principal, expiresAt: Date.now() + this.ttlMs });
    return principal;
  }

  private async load(clientId: string): Promise<Principal | null> {
    if (!isUuid(clientId)) return null;
    const row = await this.db.client.client.findUnique({ where: { id: clientId } });
    if (!row || row.status !== 'ACTIVE') return null;
    return { clientId: row.id, name: row.name, scopes: new Set(row.scopes), eventTypes: row.eventTypes, sources: row.sources, jobDefinitions: row.jobDefinitions };
  }

  /** Sem cache: a emissao de token respeita bloqueio e rotacao na hora. */
  async authenticate(clientId: string, secret: string): Promise<Principal | null> {
    const row = isUuid(clientId) ? await this.db.client.client.findUnique({ where: { id: clientId } }) : null;
    // Cliente inexistente percorre o mesmo caminho, para o tempo de resposta nao revelar quais ids existem.
    const current = this.secrets.matches(secret, row?.secretHash ?? this.decoyHash);
    const previousValid = row?.prevSecretHash != null && row.prevSecretExpiresAt != null && row.prevSecretExpiresAt > new Date();
    const previous = this.secrets.matches(secret, previousValid ? row.prevSecretHash! : this.decoyHash) && previousValid;
    if (!row || row.status !== 'ACTIVE' || !(current || previous)) return null;
    return { clientId: row.id, name: row.name, scopes: new Set(row.scopes), eventTypes: row.eventTypes, sources: row.sources, jobDefinitions: row.jobDefinitions };
  }
}
