export const SCOPES = ['events:publish', 'events:read', 'catalog:write', 'deliveries:replay', 'jobs:run', 'jobs:read', 'jobs:callback', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

export type Principal = {
  clientId: string;
  name: string;
  scopes: ReadonlySet<string>;
  eventTypes: readonly string[];
  sources: readonly string[];
  jobDefinitions: readonly string[];
};

export const isAdmin = (p: Principal): boolean => p.scopes.has('admin');
export const hasAnyScope = (p: Principal, scopes: readonly Scope[]): boolean => isAdmin(p) || scopes.some((s) => p.scopes.has(s));

/** `financeiro.*` cobre `financeiro.titulo.baixado`, mas nao `financeirox.y`. `*` cobre tudo. */
export function matchesPattern(patterns: readonly string[], value: string): boolean {
  return patterns.some((p) => p === '*' || p === value || (p.endsWith('.*') && value.startsWith(p.slice(0, -1))));
}

/** Prefixo reservado aos eventos emitidos pelo proprio motor. */
export const canPublish = (p: Principal, type: string): boolean => !type.startsWith('motor.') && matchesPattern(p.eventTypes, type);
export const canRunJob = (p: Principal, definition: string): boolean => matchesPattern(p.jobDefinitions, definition);
export const canUseSource = (p: Principal, source: string): boolean => p.sources.some((s) => s === '*' || source === s || source.startsWith(`${s}/`));
