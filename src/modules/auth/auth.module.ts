import { Module } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Redis } from 'ioredis';
import { need, type Env } from '../../config/env.js';
import { ClientSecrets } from '../../shared/crypto/client-secret.js';
import { Database } from '../../shared/db/database.js';
import { ENV } from '../../shared/tokens.js';
import type { TokenVerifier } from './domain/token-verifier.js';
import { AuthGuard } from './http/auth.guard.js';
import { PingController } from './http/ping.controller.js';
import { TokenController } from './http/token.controller.js';
import { ClientDirectory } from './infra/client-directory.js';
import { JoseTokenVerifier, localIssuer, parseExternalIssuers, TokenIssuer } from './infra/jose-tokens.js';
import { SigningKeys } from './infra/keys.js';
import { RateLimiter } from './infra/rate-limiter.js';

const TOKEN_VERIFIER = Symbol('TOKEN_VERIFIER');

@Module({
  controllers: [TokenController, PingController],
  providers: [
    { provide: SigningKeys, inject: [ENV], useFactory: (env: Env) => SigningKeys.load(need(env, 'JWT_PRIVATE_JWKS')) },
    {
      provide: TokenIssuer,
      inject: [ENV, SigningKeys],
      useFactory: (env: Env, keys: SigningKeys) => new TokenIssuer(keys, { issuer: need(env, 'JWT_ISSUER'), audience: env.JWT_AUDIENCE, ttlSeconds: env.JWT_TTL_SECONDS }),
    },
    {
      provide: TOKEN_VERIFIER,
      inject: [ENV, SigningKeys],
      useFactory: (env: Env, keys: SigningKeys) =>
        new JoseTokenVerifier([localIssuer(keys, need(env, 'JWT_ISSUER'), env.JWT_AUDIENCE), ...parseExternalIssuers(env.AUTH_EXTERNAL_ISSUERS)]),
    },
    { provide: ClientDirectory, inject: [Database, ENV], useFactory: (db: Database, env: Env) => new ClientDirectory(db, new ClientSecrets(need(env, 'SECRET_PEPPER')), env.CLIENT_CACHE_TTL_MS) },
    { provide: RateLimiter, inject: [Redis], useFactory: (redis: Redis) => new RateLimiter(redis) },
    {
      provide: APP_GUARD,
      inject: [Reflector, TOKEN_VERIFIER, ClientDirectory, RateLimiter, ENV],
      useFactory: (reflector: Reflector, tokens: TokenVerifier, clients: ClientDirectory, limiter: RateLimiter, env: Env) =>
        new AuthGuard(reflector, tokens, clients, limiter, env.RATE_LIMIT_PER_MINUTE),
    },
  ],
  exports: [RateLimiter],
})
export class AuthModule {}
