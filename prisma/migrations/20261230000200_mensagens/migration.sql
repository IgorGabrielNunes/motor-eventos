-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL,
    "client_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "event_type_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "data_version" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "subject" TEXT,
    "partition_key" TEXT,
    "envelope" JSONB NOT NULL,
    "data" JSONB,
    "status" TEXT NOT NULL,
    "delivery_count" INTEGER NOT NULL DEFAULT 0,
    "traceparent" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payload_purged_at" TIMESTAMPTZ(3),

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "messages_type_id_idx" ON "messages"("type", "id");

-- CreateIndex
CREATE UNIQUE INDEX "messages_client_id_idempotency_key_key" ON "messages"("client_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_event_type_id_fkey" FOREIGN KEY ("event_type_id") REFERENCES "event_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "messages" ADD CONSTRAINT "messages_status_ck" CHECK ("status" IN ('ROUTED', 'UNROUTED'));
CREATE INDEX "messages_unrouted_idx" ON "messages" ("id") WHERE "status" = 'UNROUTED';
-- Varredura da retencao: so o que ainda tem payload.
CREATE INDEX "messages_retention_idx" ON "messages" ("created_at") WHERE "payload_purged_at" IS NULL;
