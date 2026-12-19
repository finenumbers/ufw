-- Add DraftSession.isSeeded to distinguish unseeded drafts from intentionally emptied drafts
ALTER TABLE "draft_session" ADD COLUMN "isSeeded" BOOLEAN NOT NULL DEFAULT false;

UPDATE "draft_session"
SET "isSeeded" = true
WHERE EXISTS (
  SELECT 1 FROM "draft_rule" WHERE "draft_rule"."draftSessionId" = "draft_session"."id"
);

-- Indexes for hot foreign-key, status, and audit lookups
CREATE INDEX "server_identityId_idx" ON "server"("identityId");

CREATE INDEX "apply_session_serverId_status_idx" ON "apply_session"("serverId", "status");

CREATE INDEX "operation_log_serverId_status_updatedAt_idx" ON "operation_log"("serverId", "status", "updatedAt" DESC);

CREATE INDEX "audit_event_entityType_entityId_idx" ON "audit_event"("entityType", "entityId");

-- Enforce at most one active (PENDING/RUNNING) port scan per server at the database level
CREATE UNIQUE INDEX "port_scan_one_active_per_server_idx"
  ON "port_scan" ("serverId")
  WHERE status IN ('PENDING', 'RUNNING');
