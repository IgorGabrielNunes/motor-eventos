export type AttemptOutcome = 'SUCCESS' | 'TEMPORARY' | 'PERMANENT';

const TEMPORARY_4XX = new Set([408, 425, 429]);

/** 3xx e permanente: seguir redirect levaria payload assinado a um endereco que ninguem autorizou. */
export function outcomeOfStatus(status: number): AttemptOutcome {
  if (status >= 200 && status < 300) return 'SUCCESS';
  if (status >= 500 || TEMPORARY_4XX.has(status)) return 'TEMPORARY';
  return 'PERMANENT';
}

/** Bloqueio por allowlist nao se resolve tentando de novo; qualquer outro erro sem resposta e de rede. */
export const outcomeOfError = (err: unknown): AttemptOutcome => ((err as { code?: unknown } | null)?.code === 'EGRESS_BLOCKED' ? 'PERMANENT' : 'TEMPORARY');

export function describeHttpError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === 'TimeoutError') return 'timeout';
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && !err.message.includes(code) ? `${code}: ${err.message}` : err.message;
}

const SENSITIVE_FIELD = /("?(?:[\w-]*(?:senha|password|secret|token|authorization|api[-_]?key|cpf|cnpj|cartao|card)[\w-]*)"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"?|[^\s,;&}\]]+)/gi;

/** Trecho da resposta para diagnostico, sem o que costuma ser dado pessoal ou credencial. */
export function maskedSnippet(body: string, maxBytes = 2048): string {
  const masked = body
    .replaceAll('\u0000', '')
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer ***')
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g, '***')
    .replace(/\bwhsec_[A-Za-z0-9+/=]+/g, '***')
    .replace(SENSITIVE_FIELD, '$1"***"')
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-\d{2}\b|\b\d{2}\.?\d{3}\.?\d{3}\/\d{4}-\d{2}\b/g, '***');
  const bytes = Buffer.from(masked, 'utf8');
  return bytes.length <= maxBytes ? masked : bytes.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}
