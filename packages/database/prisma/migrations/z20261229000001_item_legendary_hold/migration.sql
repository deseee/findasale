-- Legendary early access. Legendary = organizer switch (isLegendary) or LEGENDARY rarity. Public = draftStatus PUBLISHED
-- with no sale, or on a PUBLISHED or ENDED sale.
--
-- Item.legendaryVisibleAt is written the first time ANY item goes public: publish + 12h for a Legendary item, "now" (a
-- past time, hides nothing) for every other item. A non-null value therefore also means "has been public", so syncs,
-- relists, edits, price changes and republishing never hide an item again.
-- ItemLegendaryHold lists the items that have had a real hold. It is what lets the organizer switch still hold a public
-- item that only has the "now" value, without holding one a second time (switch off and on).
-- The switch never starts a hold on an already-public auction or an item with bids: bidders would be locked out.
-- Who sees a held item earlier (Hunt Pass, rank) is decided in the app (lib/saleLocationPrivacy).
--
-- Until this migration is applied the switch sets no hold (rarity and earlyAccessUntil holds work as before). The
-- backfill below gives switch-marked items created, marked or sale-published within the last 12 hours the rest of
-- their hold.

CREATE TABLE IF NOT EXISTS "ItemLegendaryHold" (
  "itemId" TEXT NOT NULL,
  "heldAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ItemLegendaryHold_pkey" PRIMARY KEY ("itemId")
);

CREATE OR REPLACE FUNCTION fas_sale_is_public(sale_id text) RETURNS boolean AS $$
  SELECT EXISTS (SELECT 1 FROM "Sale" s WHERE s."id" = sale_id AND s."status" IN ('PUBLISHED', 'ENDED'));
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION fas_item_is_auction_or_has_bids(item_id text, listing_type text, reverse_auction boolean, current_bid double precision)
RETURNS boolean AS $$
  SELECT listing_type IN ('AUCTION', 'REVERSE_AUCTION') OR COALESCE(reverse_auction, false) OR current_bid IS NOT NULL
    OR EXISTS (SELECT 1 FROM "Bid" b WHERE b."itemId" = item_id)
    OR EXISTS (SELECT 1 FROM "MaxBidByUser" m WHERE m."itemId" = item_id);
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION fas_item_legendary_hold() RETURNS trigger AS $$
DECLARE
  utc_now timestamp := now() AT TIME ZONE 'UTC';
  was_public boolean := false;
  switched_on boolean := false;
BEGIN
  IF NEW."draftStatus" <> 'PUBLISHED' OR (NEW."saleId" IS NOT NULL AND NOT fas_sale_is_public(NEW."saleId")) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    was_public := OLD."draftStatus" = 'PUBLISHED' AND (OLD."saleId" IS NULL OR fas_sale_is_public(OLD."saleId"));
    switched_on := NEW."isLegendary" AND NOT OLD."isLegendary";
  END IF;

  IF (NEW."isLegendary" OR NEW."rarity" = 'LEGENDARY')
     AND NOT EXISTS (SELECT 1 FROM "ItemLegendaryHold" h WHERE h."itemId" = NEW."id")
     AND (
       (NOT was_public AND NEW."legendaryVisibleAt" IS NULL)
       OR (switched_on AND NEW."status" = 'AVAILABLE'
           AND NOT fas_item_is_auction_or_has_bids(NEW."id", NEW."listingType", NEW."reverseAuction", NEW."currentBid"))
     ) THEN
    NEW."legendaryVisibleAt" := utc_now + interval '12 hours';
    INSERT INTO "ItemLegendaryHold" ("itemId") VALUES (NEW."id") ON CONFLICT DO NOTHING;
  ELSIF NEW."legendaryVisibleAt" IS NULL THEN
    NEW."legendaryVisibleAt" := utc_now;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Items published while their sale was still a draft go public when the sale does.
CREATE OR REPLACE FUNCTION fas_sale_publish_legendary_hold() RETURNS trigger AS $$
BEGIN
  WITH stamped AS (
    UPDATE "Item" i
       SET "legendaryVisibleAt" = (now() AT TIME ZONE 'UTC') + CASE
             WHEN (i."isLegendary" OR i."rarity" = 'LEGENDARY')
              AND NOT EXISTS (SELECT 1 FROM "ItemLegendaryHold" h WHERE h."itemId" = i."id")
             THEN interval '12 hours' ELSE interval '0' END
     WHERE i."saleId" = NEW."id" AND i."draftStatus" = 'PUBLISHED' AND i."legendaryVisibleAt" IS NULL
    RETURNING i."id", i."isLegendary", i."rarity"
  )
  INSERT INTO "ItemLegendaryHold" ("itemId")
  SELECT "id" FROM stamped WHERE "isLegendary" OR "rarity" = 'LEGENDARY'
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Existing rows. Only items that are or were public are stamped: an item in a never-published sale keeps a null value
-- and gets its hold when the sale is published. Running holds are kept; a switch-marked item created, marked or
-- sale-published less than 12h ago gets the rest of its hold (not an auction or an item with bids). GREATEST ignores NULLs.
-- backfill:start
UPDATE "Item" i
   SET "legendaryVisibleAt" = GREATEST(
         now() AT TIME ZONE 'UTC',
         CASE WHEN i."isLegendary" OR i."rarity" = 'LEGENDARY' THEN i."earlyAccessUntil" END,
         CASE WHEN i."rarity" = 'LEGENDARY' THEN i."createdAt" + interval '12 hours' END,
         CASE WHEN i."isLegendary"
               AND NOT fas_item_is_auction_or_has_bids(i."id", i."listingType", i."reverseAuction", i."currentBid")
              THEN GREATEST(
                     i."createdAt" + interval '12 hours',
                     i."legendaryPublishedAt" + interval '12 hours',
                     (SELECT s."publishedAt" + interval '12 hours' FROM "Sale" s WHERE s."id" = i."saleId"))
         END)
 WHERE i."legendaryVisibleAt" IS NULL
   AND (
     (i."saleId" IS NULL AND i."draftStatus" = 'PUBLISHED')
     OR ((i."draftStatus" = 'PUBLISHED' OR i."earlyAccessUntil" IS NOT NULL) AND EXISTS (
           SELECT 1 FROM "Sale" s
            WHERE s."id" = i."saleId" AND (s."status" IN ('PUBLISHED', 'ENDED') OR s."publishedAt" IS NOT NULL)))
   ) /*SCOPE*/;
-- backfill:split
INSERT INTO "ItemLegendaryHold" ("itemId")
SELECT i."id" FROM "Item" i
 WHERE i."legendaryVisibleAt" IS NOT NULL AND (i."isLegendary" OR i."rarity" = 'LEGENDARY') /*SCOPE*/
ON CONFLICT DO NOTHING;
-- backfill:end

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
