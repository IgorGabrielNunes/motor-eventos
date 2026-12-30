/** Unica fronteira com o emissor de tokens. Trocar por Keycloak e outra configuracao de issuer, nao outro codigo. */
export interface TokenVerifier {
  verify(token: string): Promise<{ clientId: string; scopes: string[] }>;
}
