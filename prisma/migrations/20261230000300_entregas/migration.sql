-- CreateTable
CREATE TABLE "streams" (
    "id" UUID NOT NULL,
    "destination_id" UUID NOT NULL,
    "ordering_key" TEXT NOT NULL,
    "last_seq" BIGINT NOT NULL DEFAULT 0,
    "in_flight_delivery_id" UUID,
    "blocked_at" TIMESTAMPTZ(3),
    "gap_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "streams_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deliveries" (
    "id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "destination_id" UUID NOT NULL,
    "stream_id" UUID,
    "seq" BIGINT,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dispatch_id" UUID,
    "attempt_token" UUID,
    "lease_until" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_attempts" (
    "id" UUID NOT NULL,
    "delivery_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "http_status" INTEGER,
    "error" TEXT,
    "response_snippet" TEXT,

    CONSTRAINT "delivery_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" UUID NOT NULL,
    "delivery_id" UUID,
    "routing_key" TEXT NOT NULL,
    "traceparent" TEXT,
    "claimed_until" TIMESTAMPTZ(3),
    "published_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "streams_destination_id_ordering_key_key" ON "streams"("destination_id", "ordering_key");

-- CreateIndex
CREATE INDEX "deliveries_destination_id_status_id_idx" ON "deliveries"("destination_id", "status", "id");

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_message_id_destination_id_key" ON "deliveries"("message_id", "destination_id");

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_stream_id_seq_key" ON "deliveries"("stream_id", "seq");

-- CreateIndex
CREATE INDEX "delivery_attempts_delivery_id_id_idx" ON "delivery_attempts"("delivery_id", "id");

-- CreateIndex
CREATE INDEX "outbox_delivery_id_idx" ON "outbox"("delivery_id");

-- AddForeignKey
ALTER TABLE "streams" ADD CONSTRAINT "streams_destination_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "destinations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_destination_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "destinations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_stream_id_fkey" FOREIGN KEY ("stream_id") REFERENCES "streams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "deliveries"
  ADD CONSTRAINT "deliveries_status_ck" CHECK ("status" IN ('WAITING', 'PENDING', 'QUEUED', 'DELIVERING', 'DELIVERED', 'RETRYING', 'DEAD', 'CANCELLED', 'SKIPPED')),
  ADD CONSTRAINT "deliveries_stream_seq_ck" CHECK (("stream_id" IS NULL) = ("seq" IS NULL));
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_outcome_ck" CHECK ("outcome" IN ('SUCCESS', 'TEMPORARY', 'PERMANENT'));

-- Promocao da proxima do stream. Sem este indice, a busca percorreria todo o historico ja entregue.
CREATE INDEX "deliveries_waiting_idx" ON "deliveries" ("stream_id", "seq") WHERE "status" = 'WAITING';
CREATE INDEX "deliveries_dead_idx" ON "deliveries" ("destination_id", "id") WHERE "status" = 'DEAD';
CREATE INDEX "streams_blocked_idx" ON "streams" ("destination_id") WHERE "blocked_at" IS NOT NULL;

-- Fila do relay: contem apenas o que falta publicar, entao permanece pequeno.
CREATE INDEX "outbox_pending_idx" ON "outbox" ("id") WHERE "published_at" IS NULL;
CREATE INDEX "outbox_published_idx" ON "outbox" ("published_at") WHERE "published_at" IS NOT NULL;
