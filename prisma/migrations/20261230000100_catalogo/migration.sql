-- CreateTable
CREATE TABLE "clients" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "secret_hash" TEXT NOT NULL,
    "prev_secret_hash" TEXT,
    "prev_secret_expires_at" TIMESTAMPTZ(3),
    "scopes" TEXT[],
    "event_types" TEXT[],
    "sources" TEXT[],
    "job_definitions" TEXT[],
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "event_types" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "schema" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "destinations" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "secret_enc" TEXT NOT NULL,
    "prev_secret_enc" TEXT,
    "prev_secret_expires_at" TIMESTAMPTZ(3),
    "timeout_ms" INTEGER NOT NULL DEFAULT 15000,
    "concurrency" INTEGER NOT NULL DEFAULT 5,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "ordering_mode" TEXT NOT NULL DEFAULT 'BY_KEY',
    "on_dead" TEXT NOT NULL DEFAULT 'BLOCK',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "destinations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" UUID NOT NULL,
    "event_type_id" UUID NOT NULL,
    "destination_id" UUID NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_log" (
    "id" UUID NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "clients_name_key" ON "clients"("name");

-- CreateIndex
CREATE UNIQUE INDEX "event_types_name_version_key" ON "event_types"("name", "version");

-- CreateIndex
CREATE UNIQUE INDEX "destinations_name_key" ON "destinations"("name");

-- CreateIndex
CREATE INDEX "subscriptions_destination_id_idx" ON "subscriptions"("destination_id");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_event_type_id_destination_id_key" ON "subscriptions"("event_type_id", "destination_id");

-- CreateIndex
CREATE INDEX "audit_log_target_type_target_id_created_at_idx" ON "audit_log"("target_type", "target_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_log_created_at_idx" ON "audit_log"("created_at");

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_event_type_id_fkey" FOREIGN KEY ("event_type_id") REFERENCES "event_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_destination_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "destinations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Regras que o Prisma nao representa -----------------------------------------------------------

ALTER TABLE "clients" ADD CONSTRAINT "clients_status_ck" CHECK ("status" IN ('ACTIVE', 'DISABLED', 'SYSTEM'));
ALTER TABLE "event_types" ADD CONSTRAINT "event_types_status_ck" CHECK ("status" IN ('ACTIVE', 'DEPRECATED'));
ALTER TABLE "destinations"
  ADD CONSTRAINT "destinations_status_ck" CHECK ("status" IN ('ACTIVE', 'PAUSED')),
  ADD CONSTRAINT "destinations_ordering_mode_ck" CHECK ("ordering_mode" IN ('BY_KEY', 'STRICT', 'UNORDERED')),
  ADD CONSTRAINT "destinations_on_dead_ck" CHECK ("on_dead" IN ('BLOCK', 'SKIP')),
  ADD CONSTRAINT "destinations_timeout_ck" CHECK ("timeout_ms" BETWEEN 100 AND 120000),
  ADD CONSTRAINT "destinations_concurrency_ck" CHECK ("concurrency" BETWEEN 1 AND 200);

-- Contrato publicado e imutavel: so o status muda. Garantido no banco para valer tambem fora da aplicacao.
CREATE FUNCTION "event_types_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."name", NEW."version", NEW."schema") IS DISTINCT FROM (OLD."name", OLD."version", OLD."schema") THEN
    RAISE EXCEPTION 'versao publicada de tipo de evento e imutavel' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "event_types_immutable_tg" BEFORE UPDATE ON "event_types" FOR EACH ROW EXECUTE FUNCTION "event_types_immutable"();

CREATE FUNCTION "audit_log_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log aceita somente insercao' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER "audit_log_append_only_tg" BEFORE UPDATE OR DELETE OR TRUNCATE ON "audit_log" FOR EACH STATEMENT EXECUTE FUNCTION "audit_log_append_only"();
