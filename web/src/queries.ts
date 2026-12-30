export type DestinationHealth = { destination: { id: string; name: string }; status: string; circuit: string; waiting: number; inProgress: number; dead: number; blockedStreams: number; oldestPendingAt: string | null };
export type Stream = { id: string; destination: { name: string }; orderingKey: string; queueSize: number; blockedAt: string };
export type Job = { id: string; definition: string; status: string; percent: number; chunks: { total: number; done: number; failed: number }; createdAt: string; startedAt: string | null; finishedAt: string | null; estimatedEndAt: string | null; error: string | null };
export type Message = { id: string; type: string; source: string; partitionKey: string | null; status: string; createdAt: string; deliveries: { id: string; status: string; destination: { name: string } }[] };
export type Delivery = { id: string; status: string; attempts: number; lastError: string | null; updatedAt: string; destination: { name: string }; message: { id: string; type: string; partitionKey: string | null } };
export type Attempt = { number: number; outcome: string; startedAt: string; durationMs: number; httpStatus: number | null; error: string | null };
export type MessageDetail = Omit<Message, 'deliveries'> & { eventId: string; subject: string | null; deliveries: { id: string; status: string; sequence: string | null; attempts: number; destination: { name: string }; history: Attempt[] }[] };
export type Counter = { key: string; count: number; text: string };
export type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean } };

export const ACTIVE_JOBS = ['PENDING', 'PLANNING', 'RUNNING', 'FINALIZING', 'PAUSED', 'CANCELLING'];
export const JOB_FILTERS = { andamento: ACTIVE_JOBS, falhas: ['FAILED'], concluidas: ['COMPLETED', 'CANCELLED'] } as const;
export const DELIVERY_FILTERS = { problemas: ['DEAD', 'RETRYING'], andamento: ['WAITING', 'PENDING', 'QUEUED', 'DELIVERING'], concluidas: ['DELIVERED', 'SKIPPED', 'CANCELLED'] } as const;
export const PROBLEMS: ReadonlySet<string> = new Set(['DEAD', 'RETRYING', 'FAILED', 'OPEN', 'HALF_OPEN', 'UNROUTED', 'PAUSED', 'TEMPORARY', 'PERMANENT']);

export const HEALTH = `{
  destinationHealth { destination { id name } status circuit waiting inProgress dead blockedStreams oldestPendingAt }
  streams(filter: { blocked: true }, first: 50) { nodes { id destination { name } orderingKey queueSize blockedAt } pageInfo { hasNextPage } }
}`;
export const JOBS = `query ($status: [JobStatus!], $first: Int) {
  jobs(filter: { status: $status }, first: $first) {
    nodes { id definition status percent chunks { total done failed } createdAt startedAt finishedAt estimatedEndAt error }
    pageInfo { hasNextPage }
  }
}`;
export const MESSAGES = `query ($filter: MessageFilter, $first: Int) {
  messages(filter: $filter, first: $first) {
    nodes { id type source partitionKey status createdAt deliveries { id status destination { name } } }
    pageInfo { hasNextPage }
  }
}`;
export const DELIVERIES = `query ($status: [DeliveryStatus!], $first: Int) {
  deliveries(filter: { status: $status }, first: $first) {
    nodes { id status attempts lastError updatedAt destination { name } message { id type partitionKey } }
    pageInfo { hasNextPage }
  }
}`;
/** Sem o payload: pode ter dado de negocio, e o painel so precisa mostrar o andamento. */
export const MESSAGE = `query ($id: ID!) {
  message(id: $id) {
    id eventId type source subject partitionKey status createdAt
    deliveries { id status sequence attempts destination { name } history { number outcome startedAt durationMs httpStatus error } }
  }
}`;
