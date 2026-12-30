import { Controller, Get } from '@nestjs/common';
import type { Principal } from '../domain/principal.js';
import { CurrentPrincipal, Scopes } from './access.js';

/** Diagnostico de integracao: confirma que o token vale e quais permissoes ele carrega. */
@Controller('v1/ping')
export class PingController {
  @Get()
  @Scopes('events:read', 'jobs:read', 'events:publish')
  ping(@CurrentPrincipal() principal: Principal) {
    return { clientId: principal.clientId, name: principal.name, scopes: [...principal.scopes] };
  }
}
