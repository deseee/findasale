-- Slow lookups of organizers by the town in their address (Sentry FINDASALE-NODEJS-98 and FINDASALE-NODEJS-1G).
--
-- GET /api/cities/:slug/directory and the importers' "same name in the same city" check both ask for an address that
-- contains the town (LIKE / ILIKE '%value%'), which scanned the whole Organizer table (106,000 rows). Same fix as the
-- trigram indexes on website, phone and businessName. pg_trgm is already enabled.
--
-- LOCKING: CONCURRENTLY, one statement in the file, see z20261230010000_sale_search_text_trgm_index.
-- ROLLBACK: DROP INDEX IF EXISTS "idx_organizer_address_trgm";
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_organizer_address_trgm" ON "Organizer" USING gin ("address" gin_trgm_ops);
