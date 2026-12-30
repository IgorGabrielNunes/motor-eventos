import { Controller, Get, Inject } from '@nestjs/common';
import { need, type Env } from '../config/env.js';
import { Public } from '../modules/auth/http/access.js';
import { openApiDocument } from '../modules/ingestion/http/openapi.js';
import { jobPaths } from '../modules/jobs/http/openapi.js';
import { ENV } from '../shared/tokens.js';

@Public()
@Controller('v1/openapi.json')
export class OpenApiController {
  constructor(@Inject(ENV) private readonly env: Env) {}

  @Get()
  document() {
    return openApiDocument(need(this.env, 'JWT_ISSUER'), jobPaths);
  }
}
