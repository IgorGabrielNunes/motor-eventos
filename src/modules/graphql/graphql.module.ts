import { ApolloDriver, type ApolloDriverConfig } from '@nestjs/apollo';
import { unwrapResolverError } from '@apollo/server/errors';
import { Module } from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import type { FastifyRequest } from 'fastify';
import { GraphQLError, GraphQLScalarType, Kind, type GraphQLFormattedError } from 'graphql';
import { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import { CircuitBreaker } from '../../shared/circuit/circuit-breaker.js';
import { Database } from '../../shared/db/database.js';
import { AppError, toProblem } from '../../shared/errors.js';
import { normalizeError } from '../../shared/http/problem.filter.js';
import type { Logger } from '../../shared/logger.js';
import { ENV, LOGGER } from '../../shared/tokens.js';
import { AuthModule } from '../auth/auth.module.js';
import { DeliveryOperations } from '../delivery/infra/delivery-operations.js';
import { IngestionModule } from '../ingestion/ingestion.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { limitsRule } from './limits.js';
import { createLoaders } from './loaders.js';
import { AdministrationResolver, DestinationResolver, StreamResolver } from './resolvers/catalog.resolver.js';
import { DeliveryResolver, MessageResolver } from './resolvers/events.resolver.js';
import { JobDefinitionResolver, JobResolver } from './resolvers/jobs.resolver.js';
import { typeDefs } from './schema.js';

const dateTime = new GraphQLScalarType({
  name: 'DateTime',
  description: 'ISO 8601 com fuso',
  serialize: (value) => (value as Date).toISOString(),
  parseValue: parseDate,
  parseLiteral: (node) => parseDate(node.kind === Kind.STRING ? node.value : undefined),
});
function parseDate(value: unknown): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+(Z|[+-]\d{2}:\d{2})$/.test(value) || Number.isNaN(Date.parse(value))) throw new GraphQLError('DateTime exige ISO 8601 com fuso');
  return new Date(value);
}

/** So por variavel: literal obrigaria a reconstruir JSON a partir da AST. */
const json = new GraphQLScalarType({
  name: 'JSON',
  description: 'Qualquer JSON; na entrada, use variaveis',
  parseValue: (value) => value,
  parseLiteral: () => {
    throw new GraphQLError('JSON deve ser enviado como variavel');
  },
});

/** Erro de negocio sai com o mesmo codigo do REST; o resto vira erro interno, sem mensagem nem stack. */
export function formatError(logger: Logger) {
  return (formatted: GraphQLFormattedError, raw: unknown): GraphQLFormattedError => {
    const { message, locations, path } = formatted;
    const base = { ...(locations ? { locations } : {}), ...(path ? { path } : {}) };
    const error = unwrapResolverError(raw);
    if (error instanceof AppError) {
      const { title: _, detail: __, ...extensions } = toProblem(error);
      return { message: error.message, ...base, extensions: { ...extensions, code: error.code } };
    }
    // GraphQLError sem causa e problema da consulta (sintaxe, validacao, limites) e pode ser mostrado.
    if (error instanceof GraphQLError && !error.originalError) return { message, ...base, extensions: { code: formatted.extensions?.['code'] ?? 'GRAPHQL' } };
    logger.error({ err: error }, 'erro nao tratado em GraphQL');
    return { message: normalizeError(undefined).message, ...base, extensions: { code: 'erro-interno' } };
  };
}

@Module({
  imports: [
    AuthModule,
    IngestionModule,
    JobsModule,
    GraphQLModule.forRootAsync<ApolloDriverConfig>({
      driver: ApolloDriver,
      inject: [ENV, LOGGER, Database],
      useFactory: (env: Env, logger: Logger, db: Database): ApolloDriverConfig => ({
        path: '/graphql',
        typeDefs,
        resolvers: { DateTime: dateTime, JSON: json },
        context: (req: FastifyRequest) => ({ req, loaders: createLoaders(db) }),
        introspection: env.NODE_ENV !== 'production',
        graphiql: false,
        csrfPrevention: true,
        includeStacktraceInErrorResponses: false,
        validationRules: [limitsRule],
        formatError: formatError(logger),
        autoTransformHttpErrors: false,
        // Erro de campo e resposta parcial: 200 com `errors`, como o GraphQL define.
        preserveHttpStatusForExecutionErrors: false,
      }),
    }),
  ],
  providers: [
    MessageResolver,
    DeliveryResolver,
    DestinationResolver,
    StreamResolver,
    AdministrationResolver,
    JobResolver,
    JobDefinitionResolver,
    { provide: DeliveryOperations, inject: [Database], useFactory: (db: Database) => new DeliveryOperations(db) },
    {
      // Aqui so para leitura do estado que os workers gravam.
      provide: CircuitBreaker,
      inject: [Redis, ENV],
      useFactory: (redis: Redis, env: Env) =>
        new CircuitBreaker(redis, 'api', { failureThreshold: env.CIRCUIT_FAILURE_THRESHOLD, cooldownMs: env.CIRCUIT_COOLDOWN_MS, maxCooldownMs: env.CIRCUIT_MAX_COOLDOWN_MS }),
    },
  ],
})
export class ControlModule {}
