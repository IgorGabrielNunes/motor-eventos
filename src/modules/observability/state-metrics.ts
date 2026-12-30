import { Gauge, type Registry } from 'prom-client';
import type { Database } from '../../shared/db/database.js';
import type { Logger } from '../../shared/logger.js';

const CACHE_MS = 10_000;

/**
 * Situacao lida do Postgres a cada coleta. Exposta pela API, e nao por quem processa: o atraso do outbox
 * precisa aparecer justamente quando o relay esta parado. Com varias replicas, use max() nas consultas.
 */
export class StateMetrics {
  private readonly gauges;
  private refreshed = 0;
  private refreshing: Promise<void> | null = null;

  constructor(
    registry: Registry,
    private readonly db: Database,
    private readonly logger: Logger,
  ) {
    const registers = [registry];
    const refresh = () => this.refresh();
    // prom-client coleta todos em paralelo; a leitura em andamento e compartilhada.
    const gauge = <L extends string>(name: string, help: string, labelNames: L[] = []) => new Gauge<L>({ name, help, labelNames, registers, collect: refresh });
    this.gauges = {
      outboxOldest: gauge('motor_outbox_oldest_seconds', 'Idade do item mais antigo do outbox ainda nao publicado'),
      outboxPending: gauge('motor_outbox_pending', 'Itens do outbox aguardando publicacao'),
      deliveries: gauge('motor_deliveries', 'Entregas nao concluidas ou mortas, por estado', ['destination', 'status']),
      waitingOldest: gauge('motor_delivery_waiting_oldest_seconds', 'Idade da entrega WAITING mais antiga', ['destination']),
      blocked: gauge('motor_streams_blocked', 'Filas paradas por entrega morta', ['destination']),
      unrouted: gauge('motor_messages_unrouted', 'Mensagens aceitas sem nenhum destino'),
      jobs: gauge('motor_jobs', 'Jobs por estado nao final', ['status']),
      heartbeat: gauge('motor_job_heartbeat_age_seconds', 'Maior tempo sem heartbeat entre execucoes ASYNC', ['definition']),
      failure: gauge('motor_state_metrics_failed', '1 se a ultima leitura do Postgres falhou'),
    };
  }

  private refresh(): Promise<void> {
    if (Date.now() - this.refreshed < CACHE_MS) return Promise.resolve();
    this.refreshing ??= this.read()
      .then(() => this.gauges.failure.set(0))
      .catch((err: unknown) => {
        this.logger.error({ err }, 'metricas de estado nao atualizadas');
        this.gauges.failure.set(1);
      })
      .finally(() => {
        this.refreshed = Date.now();
        this.refreshing = null;
      });
    return this.refreshing;
  }

  private async read(): Promise<void> {
    const sql = this.db.client;
    const [outbox, deliveries, waiting, blocked, unrouted, jobs, heartbeats] = await Promise.all([
      sql.$queryRaw<{ oldest: number; pending: number }[]>`
        SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::float8 AS oldest, count(*)::int AS pending FROM outbox WHERE published_at IS NULL`,
      sql.$queryRaw<{ destination: string; status: string; n: number }[]>`
        SELECT t.name AS destination, s.status, (SELECT count(*)::int FROM deliveries d WHERE d.destination_id = t.id AND d.status = s.status) AS n
          FROM destinations t CROSS JOIN unnest(ARRAY['WAITING', 'PENDING', 'QUEUED', 'DELIVERING', 'RETRYING', 'DEAD']) AS s(status)`,
      sql.$queryRaw<{ destination: string; age: number }[]>`
        SELECT t.name AS destination, COALESCE(EXTRACT(EPOCH FROM now() - w.created_at), 0)::float8 AS age
          FROM destinations t LEFT JOIN LATERAL (SELECT created_at FROM deliveries d WHERE d.destination_id = t.id AND d.status = 'WAITING' ORDER BY id LIMIT 1) w ON true`,
      sql.$queryRaw<{ destination: string; n: number }[]>`
        SELECT t.name AS destination, count(s.id)::int AS n FROM destinations t LEFT JOIN streams s ON s.destination_id = t.id AND s.blocked_at IS NOT NULL GROUP BY t.name`,
      sql.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM messages WHERE status = 'UNROUTED'`,
      sql.$queryRaw<{ status: string; n: number }[]>`
        SELECT s.status, (SELECT count(*)::int FROM jobs j WHERE j.status = s.status) AS n FROM unnest(ARRAY['PENDING', 'PLANNING', 'RUNNING', 'FINALIZING', 'PAUSED', 'CANCELLING']) AS s(status)`,
      sql.$queryRaw<{ definition: string; age: number }[]>`
        SELECT d.name AS definition, max(EXTRACT(EPOCH FROM now() - c.heartbeat_at))::float8 AS age
          FROM job_chunks c JOIN jobs j ON j.id = c.job_id JOIN job_definitions d ON d.id = j.definition_id
         WHERE c.status = 'RUNNING' AND d.mode = 'ASYNC' AND c.heartbeat_at IS NOT NULL GROUP BY d.name`,
    ]);
    const g = this.gauges;
    g.outboxOldest.set(outbox[0]!.oldest);
    g.outboxPending.set(outbox[0]!.pending);
    for (const r of deliveries) g.deliveries.set({ destination: r.destination, status: r.status }, r.n);
    for (const r of waiting) g.waitingOldest.set({ destination: r.destination }, r.age);
    for (const r of blocked) g.blocked.set({ destination: r.destination }, r.n);
    g.unrouted.set(unrouted[0]!.n);
    for (const r of jobs) g.jobs.set({ status: r.status }, r.n);
    g.heartbeat.reset(); // execucao encerrada some da metrica
    for (const r of heartbeats) g.heartbeat.set({ definition: r.definition }, r.age);
  }
}
