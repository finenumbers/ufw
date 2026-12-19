-- Enforce single-admin invariant atomically at the database level
CREATE UNIQUE INDEX "user_singleton_idx" ON "user" ((true));
