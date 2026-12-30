type Retry = { deliveryLimit?: number; retryMinMs?: number; retryMaxMs?: number };
export function buildDefinitions(options: {
  vhost?: string;
  passwords: { admin: string; relay: string; worker: string; jobWorker: string };
  deliveries?: Retry;
  jobs?: Retry;
}): { vhosts: object[]; users: object[]; permissions: object[]; policies: object[] };
