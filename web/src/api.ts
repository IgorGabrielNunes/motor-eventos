export class ApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export type Session = { scopes: ReadonlySet<string>; query: <T>(document: string, variables?: object) => Promise<T> };

/**
 * Credencial e token ficam so nesta closure: nada vai para localStorage, cookie ou URL, e recarregar a pagina encerra a sessao.
 * A credencial permanece em memoria porque o token dura poucos minutos e o painel fica aberto o dia todo.
 */
export async function openSession(clientId: string, clientSecret: string, http: typeof fetch = (...args) => fetch(...args)): Promise<Session> {
  const send = async (path: string, body: object, headers: Record<string, string> = {}): Promise<Response> => {
    try {
      return await http(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    } catch {
      throw new ApiError('sem-conexao', 'Sem conexao com a API');
    }
  };

  let token = '';
  let expiresAt = 0;
  let renewing: Promise<string> | null = null;
  const authenticate = async (): Promise<string> => {
    const response = await send('/oauth/token', { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret });
    if (response.status >= 500) throw new ApiError('sem-conexao', 'API indisponivel');
    if (response.status === 429) throw new ApiError('limite', 'Limite de tentativas');
    if (!response.ok) throw new ApiError('nao-autenticado', 'Credencial recusada');
    const granted = (await response.json()) as { access_token: string; expires_in: number; scope: string };
    token = granted.access_token;
    expiresAt = Date.now() + (granted.expires_in - 30) * 1000;
    return granted.scope;
  };
  /** Varias consultas vencem juntas; so uma renova. */
  const renew = () => (renewing ??= authenticate().finally(() => (renewing = null)));

  const scopes = new Set((await renew()).split(' '));

  const query = async <T>(document: string, variables: object = {}, retry = true): Promise<T> => {
    if (Date.now() >= expiresAt) await renew();
    const response = await send('/graphql', { query: document, variables }, { authorization: `Bearer ${token}` });
    if (response.status >= 500) throw new ApiError('sem-conexao', 'API indisponivel');
    const result = (await response.json()) as { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
    const error = result.errors?.[0];
    if (error) {
      const code = error.extensions?.code ?? 'erro';
      if (code === 'nao-autenticado' && retry) {
        // Chave de assinatura trocada ou relogio adiantado: renova uma vez. Cliente bloqueado falha aqui e encerra a sessao.
        await renew();
        return query<T>(document, variables, false);
      }
      throw new ApiError(code, error.message);
    }
    return result.data as T;
  };
  return { scopes, query: (document, variables) => query(document, variables) };
}

export const can = (session: Session, ...scopes: string[]): boolean => session.scopes.has('admin') || scopes.some((s) => session.scopes.has(s));
