/** Erro de negocio com traducao direta para RFC 9457. Nao depende de framework. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    /** Identificador estavel; vira `type: urn:motor:erro:<code>`. */
    readonly code: string,
    readonly title: string,
    readonly detail?: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail ?? title);
    this.name = 'AppError';
  }
}

export const badRequest = (detail: string, extra?: Record<string, unknown>) => new AppError(400, 'requisicao-invalida', 'Requisicao invalida', detail, extra);
export const unauthorized = (detail = 'Credencial ausente ou invalida') => new AppError(401, 'nao-autenticado', 'Nao autenticado', detail);
export const forbidden = (detail: string) => new AppError(403, 'acesso-negado', 'Acesso negado', detail);
export const notFound = (what: string) => new AppError(404, 'nao-encontrado', 'Nao encontrado', `${what} nao encontrado(a)`);
export const conflict = (code: string, detail: string, extra?: Record<string, unknown>) => new AppError(409, code, 'Conflito', detail, extra);
export const unprocessable = (code: string, detail: string, extra?: Record<string, unknown>) => new AppError(422, code, 'Conteudo nao processavel', detail, extra);

export type Problem = { type: string; title: string; status: number; detail?: string } & Record<string, unknown>;

export function toProblem(err: AppError): Problem {
  return { ...err.extra, type: `urn:motor:erro:${err.code}`, title: err.title, status: err.status, ...(err.detail ? { detail: err.detail } : {}) };
}
