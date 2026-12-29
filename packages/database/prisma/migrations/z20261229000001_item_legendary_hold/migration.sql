-- Legendary early access: stamp Item.legendaryVisibleAt (publish + 12h) the first time a Legendary item goes public.
-- Legendary = organizer switch (isLegendary) or LEGENDARY rarity. Public = draftStatus PUBLISHED on a PUBLISHED or ENDED
-- sale. A trigger covers every writer (create, update, set-based update, raw SQL, imports, jobs, sale publish).
-- The value is written once and never moved, so syncs, relists, edits and republishing never hide a public item again.
-- Who sees the item earlier (Hunt Pass, rank) is decided in the app (lib/saleLocationPrivacy).

CREATE OR REPLACE FUNCTION fas_item_legendary_hold() RETURNS trigger AS $$
DECLARE
  utc_now timestamp;
  was_public boolean := false;
BEGIN
  IF NEW."legendaryVisibleAt" IS NOT NULL
     OR NOT (NEW."isLegendary" OR NEW."rarity" = 'LEGENDARY')
     OR NEW."draftStatus" <> 'PUBLISHED'
     OR NEW."saleId" IS NULL
     OR NOT EXISTS (SELECT 1 FROM "Sale" s WHERE s."id" = NEW."saleId" AND s."status" IN ('PUBLISHED', 'ENDED')) THEN
    RETURN NEW;
  END IF;

  utc_now := now() AT TIME ZONE 'UTC';
  IF TG_OP = 'UPDATE' THEN
    was_public := OLD."draftStatus" = 'PUBLISHED' AND OLD."saleId" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "Sale" s WHERE s."id" = OLD."saleId" AND s."status" IN ('PUBLISHED', 'ENDED'));
  END IF;

  IF NOT was_public THEN
    NEW."legendaryVisibleAt" := utc_now + interval '12 hours';
  ELSIF NEW."isLegendary" AND NOT OLD."isLegendary" AND OLD."rarity" <> 'LEGENDARY' AND NEW."status" = 'AVAILABLE' THEN
    -- The organizer just marked a public item Legendary.
    NEW."legendaryVisibleAt" := utc_now + interval '12 hours';
  ELSE
    -- Already public: record that, hide nothing.
    NEW."legendaryVisibleAt" := utc_now;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Items published while their sale was still a draft go public when the sale does.
CREATE OR REPLACE FUNCTION fas_sale_publish_legendary_hold() RETURNS trigger AS $$
BEGIN
  UPDATE "Item"
     SET "legendaryVisibleAt" = (now() AT TIME ZONE 'UTC') + interval '12 hours'
   WHERE "saleId" = NEW."id"
     AND "draftStatus" = 'PUBLISHED'
     AND ("isLegendary" OR "rarity" = 'LEGENDARY')
     AND "legendaryVisibleAt" IS NULL;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Existing rows: anything that has been public (or was held before) is recorded as such, keeping any hold still running,
-- so nothing already public is hidden. GREATEST ignores NULLs.
UPDATE "Item" i
   SET "legendaryVisibleAt" = GREATEST(
         now() AT TIME ZONE 'UTC',
         i."earlyAccessUntil",
         CASE WHEN i."rarity" = 'LEGENDARY' THEN i."createdAt" + interval '12 hours' END)
 WHERE i."legendaryVisibleAt" IS NULL
   AND (i."isLegendary" OR i."rarity" = 'LEGENDARY')
   AND (i."earlyAccessUntil" IS NOT NULL
        OR (i."draftStatus" = 'PUBLISHED' AND EXISTS (
              SELECT 1 FROM "Sale" s
               WHERE s."id" = i."saleId" AND (s."status" IN ('PUBLISHED', 'ENDED') OR s."publishedAt" IS NOT NULL))));

DROP TRIGGER IF EXISTS "Item_legendary_hold" ON "Item";
CREATE TRIGGER "Item_legendary_hold"
  BEFORE INSERT OR UPDATE OF "draftStatus", "isLegendary", "rarity", "saleId" ON "Item"
  FOR EACH ROW EXECUTE FUNCTION fas_item_legendary_hold();

DROP TRIGGER IF EXISTS "Sale_publish_legendary_hold" ON "Sale";
CREATE TRIGGER "Sale_publish_legendary_hold"
  AFTER UPDATE OF "status" ON "Sale"
  FOR EACH ROW
  WHEN (OLD."status" NOT IN ('PUBLISHED', 'ENDED') AND NEW."status" IN ('PUBLISHED', 'ENDED'))
  EXECUTE FUNCTION fas_sale_publish_legendary_hold();
