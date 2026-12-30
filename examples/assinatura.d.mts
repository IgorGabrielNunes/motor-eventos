import type { IncomingMessage, ServerResponse } from 'node:http';

export function assinaturaValida(secret: string, headers: Record<string, string | string[] | undefined>, corpo: string, agora?: number): boolean;
export function lerCorpo(req: IncomingMessage): Promise<string>;
export function log(campos: object): void;
export function responder(res: ServerResponse, status: number, corpo?: unknown): void;
