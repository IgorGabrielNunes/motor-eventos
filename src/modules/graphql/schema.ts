/** Contrato GraphQL. Schema-first: o SDL e a fonte, e um teste compara cada campo com os resolvers. */
export const typeDefs = /* GraphQL */ `
  scalar DateTime
  scalar JSON

  enum MessageStatus { ROUTED UNROUTED }
  enum DeliveryStatus { WAITING PENDING QUEUED DELIVERING DELIVERED RETRYING DEAD CANCELLED SKIPPED }
  enum ReplayableStatus { DEAD DELIVERED CANCELLED SKIPPED }
  enum AttemptOutcome { SUCCESS TEMPORARY PERMANENT }
  enum OrderingMode { BY_KEY STRICT UNORDERED }
  enum OnDead { BLOCK SKIP }
  enum DestinationStatus { ACTIVE PAUSED }
  enum CircuitState { CLOSED HALF_OPEN OPEN }
  enum JobMode { CHUNKED ASYNC LOCAL }
  enum JobStatus { PENDING PLANNING RUNNING FINALIZING COMPLETED FAILED PAUSED CANCELLING CANCELLED }
  enum ConcurrencyPolicy { QUEUE REJECT REPLACE }

  type PageInfo { endCursor: String, hasNextPage: Boolean! }

  type Message {
    id: ID!
    eventId: String!
    type: String!
    dataVersion: String!
    source: String!
    subject: String
    partitionKey: String
    status: MessageStatus!
    deliveryCount: Int!
    createdAt: DateTime!
    "Nulo depois da retencao"
    data: JSON
    payloadPurgedAt: DateTime
    deliveries: [Delivery!]!
  }
  type MessageConnection { nodes: [Message!]!, pageInfo: PageInfo! }

  type Delivery {
    "Igual ao webhook-id recebido pelo destino"
    id: ID!
    status: DeliveryStatus!
    "Posicao na fila do destino para a chave; nulo quando UNORDERED"
    sequence: String
    attempts: Int!
    lastError: String
    createdAt: DateTime!
    updatedAt: DateTime!
    completedAt: DateTime
    message: Message!
    destination: DestinationRef!
    history: [DeliveryAttempt!]!
  }
  type DeliveryConnection { nodes: [Delivery!]!, pageInfo: PageInfo! }
  type DeliveryAttempt { number: Int!, outcome: AttemptOutcome!, startedAt: DateTime!, durationMs: Int!, httpStatus: Int, error: String, responseSnippet: String }

  type DestinationRef { id: ID!, name: String! }
  type Destination {
    id: ID!
    name: String!
    url: String!
    status: DestinationStatus!
    timeoutMs: Int!
    concurrency: Int!
    orderingMode: OrderingMode!
    onDead: OnDead!
    createdAt: DateTime!
    updatedAt: DateTime!
    subscriptions: [Subscription!]!
  }
  type Subscription { id: ID!, eventType: String!, version: String!, active: Boolean! }
  type DestinationHealth {
    destination: DestinationRef!
    status: DestinationStatus!
    circuit: CircuitState!
    "Aguardando a anterior da mesma chave"
    waiting: Int!
    "Na fila, em entrega ou em nova tentativa"
    inProgress: Int!
    dead: Int!
    blockedStreams: Int!
    oldestPendingAt: DateTime
  }

  type Stream {
    id: ID!
    destination: DestinationRef!
    orderingKey: String!
    lastSequence: String!
    "Entregas esperando a vez"
    queueSize: Int!
    blocked: Boolean!
    blockedAt: DateTime
    gapCount: Int!
    inFlightDeliveryId: ID
  }
  type StreamConnection { nodes: [Stream!]!, pageInfo: PageInfo! }

  type EventType { id: ID!, name: String!, version: String!, schema: JSON!, status: String!, createdAt: DateTime! }

  type JobChunks { total: Int!, done: Int!, failed: Int! }
  type Job {
    id: ID!
    definition: String!
    version: Int!
    mode: JobMode!
    status: JobStatus!
    percent: Int!
    chunks: JobChunks!
    concurrencyKey: String
    runAfter: DateTime
    createdAt: DateTime!
    startedAt: DateTime
    finishedAt: DateTime
    estimatedEndAt: DateTime
    error: String
    result: JSON
  }
  type JobConnection { nodes: [Job!]!, pageInfo: PageInfo! }
  type JobDefinition {
    id: ID!
    name: String!
    version: Int!
    mode: JobMode!
    destination: DestinationRef
    handler: String
    paramsSchema: JSON!
    maxConcurrency: Int!
    chunkTimeoutMs: Int!
    heartbeatTimeoutMs: Int!
    retryOnLost: Boolean!
    windowStart: String
    windowEnd: String
    windowTimeZone: String!
    concurrencyPolicy: ConcurrencyPolicy!
    status: String!
    createdAt: DateTime!
  }

  type Client {
    id: ID!
    name: String!
    scopes: [String!]!
    eventTypes: [String!]!
    sources: [String!]!
    jobDefinitions: [String!]!
    status: String!
    createdAt: DateTime!
  }

  input MessageFilter { type: String, status: MessageStatus, partitionKey: String, from: DateTime, to: DateTime }
  input DeliveryFilter { destinationId: ID, messageId: ID, streamId: ID, status: [DeliveryStatus!] }
  input StreamFilter { destinationId: ID, blocked: Boolean, orderingKey: String }
  input JobFilter { definition: String, status: [JobStatus!], concurrencyKey: String }

  type Query {
    message(id: ID!): Message
    messages(filter: MessageFilter, first: Int = 20, after: String): MessageConnection!
    deliveries(filter: DeliveryFilter, first: Int = 20, after: String): DeliveryConnection!
    streams(filter: StreamFilter, first: Int = 20, after: String): StreamConnection!
    destinations: [Destination!]!
    destinationHealth(destinationId: ID): [DestinationHealth!]!
    eventTypes: [EventType!]!
    job(id: ID!): Job
    jobs(filter: JobFilter, first: Int = 20, after: String): JobConnection!
    jobDefinitions: [JobDefinition!]!
  }

  input EventInput {
    specversion: String = "1.0"
    id: String!
    type: String!
    dataversion: String!
    source: String!
    subject: String
    partitionkey: String
    time: String
    data: JSON!
    "Demais atributos CloudEvents"
    extensions: JSON
  }
  input RegisterEventTypeInput { name: String!, version: String!, schema: JSON! }
  input CreateDestinationInput { name: String!, url: String!, timeoutMs: Int, concurrency: Int, orderingMode: OrderingMode, onDead: OnDead, secret: String }
  input UpdateDestinationInput { url: String, timeoutMs: Int, concurrency: Int, orderingMode: OrderingMode, onDead: OnDead, rotateSecret: Boolean }
  input CreateSubscriptionInput { eventType: String!, version: String!, destinationId: ID! }
  input ReplayFilter { destinationId: ID, eventType: String, status: ReplayableStatus, from: DateTime, to: DateTime }
  input ExecutionWindowInput { start: String!, end: String!, timeZone: String }
  input RegisterJobDefinitionInput {
    name: String!
    mode: JobMode!
    destinationId: ID
    handler: String
    executorClientId: ID
    paramsSchema: JSON!
    maxConcurrency: Int
    executorMaxConcurrency: Int
    chunkTimeoutMs: Int
    heartbeatTimeoutMs: Int
    retryOnLost: Boolean
    window: ExecutionWindowInput
    concurrencyPolicy: ConcurrencyPolicy
  }
  input StartJobInput { definition: String!, version: Int, params: JSON, concurrencyKey: String, runAfter: DateTime }
  input CreateClientInput { name: String!, scopes: [String!]!, eventTypes: [String!], sources: [String!], jobDefinitions: [String!] }

  type PublishResult { messageId: ID!, eventId: String!, status: MessageStatus!, deliveries: Int!, acceptedAt: DateTime!, replayed: Boolean! }
  "O secret aparece somente nesta resposta"
  type DestinationWithSecret { destination: Destination!, secret: String }
  "O secret aparece somente nesta resposta"
  type ClientWithSecret { client: Client!, secret: String! }
  type ReplayFailure { deliveryId: ID!, code: String!, reason: String! }
  type ReplayResult {
    dryRun: Boolean!
    "Entregas que atendem ao filtro, inclusive alem do limite"
    matched: Int!
    "Reenviadas; em dryRun, as que seriam"
    deliveryIds: [ID!]!
    failures: [ReplayFailure!]!
  }

  type Mutation {
    publishEvent(idempotencyKey: String!, event: EventInput!): PublishResult!
    registerEventType(input: RegisterEventTypeInput!): EventType!
    createDestination(input: CreateDestinationInput!): DestinationWithSecret!
    updateDestination(id: ID!, input: UpdateDestinationInput!): DestinationWithSecret!
    pauseDestination(id: ID!): Destination!
    resumeDestination(id: ID!): Destination!
    createSubscription(input: CreateSubscriptionInput!): Subscription!
    replayDelivery(id: ID!, allowOutOfOrder: Boolean = false): Delivery!
    replayDeliveries(filter: ReplayFilter!, limit: Int = 100, dryRun: Boolean = false, allowOutOfOrder: Boolean = false): ReplayResult!
    skipDelivery(id: ID!, reason: String!): Delivery!
    cancelDelivery(id: ID!): Delivery!
    registerJobDefinition(input: RegisterJobDefinitionInput!): JobDefinition!
    startJob(idempotencyKey: String!, input: StartJobInput!): Job!
    cancelJob(id: ID!): Job!
    pauseJob(id: ID!): Job!
    resumeJob(id: ID!): Job!
    retryFailedChunks(id: ID!): Job!
    createClient(input: CreateClientInput!): ClientWithSecret!
    rotateClientSecret(id: ID!): ClientWithSecret!
    disableClient(id: ID!): Client!
  }
`;
