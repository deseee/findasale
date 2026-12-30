-- Slow search query (Sentry FINDASALE-NODEJS-4Z).
--
-- GET /api/search (packages/backend/src/routes/search.ts) looks up organizers with
-- businessName `contains` + mode insensitive, i.e. ILIKE '%value%'. A btree index can't serve
-- that, so every search scanned the whole Organizer table (~84k rows).
--
-- Same fix as 20260808180000_organizer_website_phone_trgm_indexes: a GIN trigram index, which the
-- planner uses for LIKE and ILIKE. pg_trgm is already enabled by
-- 20260310000001_add_item_fulltext_search_indexes; IF NOT EXISTS makes a re-run safe.
-- Terms under three characters contain no trigram and still scan.
--
-- No schema.prisma change, as with the other trigram indexes (raw SQL only).
--
-- LOCKING: plain CREATE INDEX blocks writes to Organizer (not reads) while it builds, a few seconds
-- at this size. ROLLBACK: DROP INDEX IF EXISTS "idx_organizer_businessname_trgm";

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "idx_organizer_businessname_trgm"
  ON "Organizer" USING gin ("businessName" gin_trgm_ops);
