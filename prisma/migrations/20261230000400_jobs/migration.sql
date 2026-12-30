-- AlterTable
ALTER TABLE "outbox" ADD COLUMN     "job_chunk_id" UUID;

-- CreateTable
CREATE TABLE "job_definitions" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "mode" TEXT NOT NULL,
    "destination_id" UUID,
    "handler" TEXT,
    "executor_client_id" UUID,
    "params_schema" JSONB NOT NULL,
    "max_concurrency" INTEGER NOT NULL DEFAULT 2,
    "chunk_timeout_ms" INTEGER NOT NULL DEFAULT 60000,
    "heartbeat_timeout_ms" INTEGER NOT NULL DEFAULT 300000,
    "retry_on_lost" BOOLEAN NOT NULL DEFAULT false,
    "window_start" TEXT,
    "window_end" TEXT,
    "window_time_zone" TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    "concurrency_policy" TEXT NOT NULL DEFAULT 'QUEUE',
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "job_definitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "job_executors" (
    "destination_id" UUID NOT NULL,
    "max_concurrency" INTEGER NOT NULL DEFAULT 2,
    "current_limit" INTEGER NOT NULL DEFAULT 2,
    "success_streak" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "job_executors_pkey" PRIMARY KEY ("destination_id")
);

-- CreateTable
CREATE TABLE "jobs" (
    "id" UUID NOT NULL,
    "definition_id" UUID NOT NULL,
    "client_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "params_hash" TEXT NOT NULL,
    "concurrency_key" TEXT,
    "holds_key" BOOLEAN NOT NULL DEFAULT false,
    "params" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "resume_status" TEXT,
    "total_chunks" INTEGER NOT NULL DEFAULT 0,
    "done_chunks" INTEGER NOT NULL DEFAULT 0,
    "failed_chunks" INTEGER NOT NULL DEFAULT 0,
    "run_after" TIMESTAMPTZ(3),
    "result" JSONB,
    "error" TEXT,
    "traceparent" TEXT,
    "finishes" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "job_chunks" (
    "id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dispatch_id" UUID,
    "attempt_token" UUID,
    "lease_until" TIMESTAMPTZ(3),
    "heartbeat_at" TIMESTAMPTZ(3),
    "progress" DOUBLE PRECISION,
    "error" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "job_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "job_definitions_destination_id_idx" ON "job_definitions"("destination_id");

-- CreateIndex
CREATE UNIQUE INDEX "job_definitions_name_version_key" ON "job_definitions"("name", "version");

-- CreateIndex
CREATE INDEX "jobs_definition_id_id_idx" ON "jobs"("definition_id", "id");

-- CreateIndex
CREATE INDEX "jobs_concurrency_key_id_idx" ON "jobs"("concurrency_key", "id");

-- CreateIndex
CREATE UNIQUE INDEX "jobs_client_id_idempotency_key_key" ON "jobs"("client_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "job_chunks_job_id_number_key" ON "job_chunks"("job_id", "number");

-- CreateIndex
CREATE INDEX "outbox_job_chunk_id_idx" ON "outbox"("job_chunk_id");

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_job_chunk_id_fkey" FOREIGN KEY ("job_chunk_id") REFERENCES "job_chunks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_definitions" ADD CONSTRAINT "job_definitions_destination_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "destinations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_definitions" ADD CONSTRAINT "job_definitions_executor_client_id_fkey" FOREIGN KEY ("executor_client_id") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_executors" ADD CONSTRAINT "job_executors_destination_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "destinations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_definition_id_fkey" FOREIGN KEY ("definition_id") REFERENCES "job_definitions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_chunks" ADD CONSTRAINT "job_chunks_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "outbox" ADD CONSTRAINT "outbox_single_source_ck" CHECK (num_nonnulls("delivery_id", "job_chunk_id") = 1);

ALTER TABLE "job_definitions"
  ADD CONSTRAINT "job_definitions_mode_ck" CHECK (
    ("mode" = 'CHUNKED' AND "destination_id" IS NOT NULL AND "handler" IS NULL) OR
    ("mode" = 'ASYNC' AND "destination_id" IS NOT NULL AND "handler" IS NULL AND "executor_client_id" IS NOT NULL) OR
    ("mode" = 'LOCAL' AND "destination_id" IS NULL AND "handler" IS NOT NULL)),
  ADD CONSTRAINT "job_definitions_policy_ck" CHECK ("concurrency_policy" IN ('QUEUE', 'REJECT', 'REPLACE')),
  ADD CONSTRAINT "job_definitions_status_ck" CHECK ("status" IN ('ACTIVE', 'DISABLED')),
  ADD CONSTRAINT "job_definitions_limits_ck" CHECK ("max_concurrency" BETWEEN 1 AND 100 AND "chunk_timeout_ms" BETWEEN 100 AND 300000 AND "heartbeat_timeout_ms" BETWEEN 100 AND 86400000),
  ADD CONSTRAINT "job_definitions_window_ck" CHECK (("window_start" IS NULL) = ("window_end" IS NULL));
ALTER TABLE "job_executors" ADD CONSTRAINT "job_executors_limit_ck" CHECK ("current_limit" BETWEEN 1 AND "max_concurrency");
ALTER TABLE "jobs"
  ADD CONSTRAINT "jobs_status_ck" CHECK ("status" IN ('PENDING', 'PLANNING', 'RUNNING', 'FINALIZING', 'COMPLETED', 'FAILED', 'PAUSED', 'CANCELLING', 'CANCELLED')),
  ADD CONSTRAINT "jobs_resume_ck" CHECK (("status" = 'PAUSED') = ("resume_status" IS NOT NULL));
ALTER TABLE "job_chunks" ADD CONSTRAINT "job_chunks_status_ck" CHECK ("status" IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRYING', 'DONE', 'FAILED', 'LOST', 'CANCELLED'));

-- Garantia final de "um job ativo por chave", independente da logica da aplicacao.
CREATE UNIQUE INDEX "jobs_active_key_idx" ON "jobs" ("concurrency_key") WHERE "holds_key";
CREATE INDEX "jobs_open_idx" ON "jobs" ("id") WHERE "status" IN ('PENDING', 'PLANNING', 'RUNNING', 'FINALIZING', 'CANCELLING');
CREATE INDEX "jobs_failed_idx" ON "jobs" ("finished_at") WHERE "status" = 'FAILED';
CREATE INDEX "job_chunks_pending_idx" ON "job_chunks" ("job_id", "number") WHERE "status" = 'PENDING';
CREATE INDEX "job_chunks_in_flight_idx" ON "job_chunks" ("job_id") WHERE "status" IN ('QUEUED', 'RUNNING', 'RETRYING');

CREATE FUNCTION "job_definitions_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
    RAISE EXCEPTION 'versao publicada de definicao de job e imutavel' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "job_definitions_immutable_tg" BEFORE UPDATE ON "job_definitions" FOR EACH ROW EXECUTE FUNCTION "job_definitions_immutable"();

-- Produtor dos eventos do proprio motor. Status SYSTEM e hash vazio: nao autentica.
INSERT INTO "clients" ("id", "name", "secret_hash", "scopes", "event_types", "sources", "job_definitions", "status")
VALUES ('00000000-0000-7000-8000-000000000001', 'motor', '', '{}', '{motor.*}', '{motor}', '{}', 'SYSTEM');
INSERT INTO "event_types" ("id", "name", "version", "schema")
SELECT uuidv7(), t, '1', '{"type":"object","required":["jobId","definition","status"],"properties":{"jobId":{"type":"string"},"definition":{"type":"string"},"version":{"type":"integer"},"status":{"type":"string"},"concurrencyKey":{"type":["string","null"]},"totalChunks":{"type":"integer"},"doneChunks":{"type":"integer"},"failedChunks":{"type":"integer"},"error":{"type":["string","null"]}}}'::jsonb
  FROM unnest(ARRAY['motor.job.concluido', 'motor.job.falhou', 'motor.job.cancelado']) AS t;

-- Descartes pendentes de jobs FAILED: sem o indice, a liberacao teria de varrer todos os jobs falhos.
CREATE INDEX "job_chunks_discard_idx" ON "job_chunks" ("job_id") WHERE "number" = -2 AND "status" = 'PENDING';
