-- Legendary early access. Legendary = organizer switch (isLegendary) or LEGENDARY rarity. Public = draftStatus PUBLISHED
-- with no sale, or on a PUBLISHED or ENDED sale.
--
-- Item.legendaryVisibleAt is written the first time ANY item goes public: publish + 12h for a Legendary item, "now" (a
-- past time, hides nothing) for every other item. A non-null value therefore also means "has been public", so syncs,
-- relists, edits, price changes and republishing never hide an item again.
-- ItemLegendaryHold lists the items that have had a real hold. It is what lets the organizer switch still hold a public
-- item that only has the "now" value, without holding one a second time (switch off and on). The row
-- '__backfill_done__' is written by the next migration when every existing item has been stamped.
-- The switch never starts a hold on an already-public auction or an item with bids: bidders would be locked out.
-- Who sees a held item earlier (Hunt Pass, rank) is decided in the app (lib/saleLocationPrivacy).
--
-- Applying on a live database: this migration only creates a table, functions and triggers. The triggers are created
-- with a short lock_timeout and retried, so writers are never queued behind it for long. Existing rows are stamped by
-- z20261229000002 in small committed batches. Until it finishes, the triggers treat an unstamped item as what it was
-- before the change (see fas_item_existing_stamp), so nothing public is re-hidden.
-- Until this migration is applied the switch sets no hold (rarity and earlyAccessUntil holds work as before).
--
-- If either migration fails it is safe to run again:
--   prisma migrate resolve --rolled-back <folder name>   then   prisma migrate deploy

CREATE TABLE IF NOT EXISTS "ItemLegendaryHold" (
  "itemId" TEXT NOT NULL,
  "heldAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ItemLegendaryHold_pkey" PRIMARY KEY ("itemId")
);

-- When the triggers arrived. Items created since then are stamped by the triggers the moment they are public.
INSERT INTO "ItemLegendaryHold" ("itemId", "heldAt")
VALUES ('__triggers_installed__', now() AT TIME ZONE 'UTC') ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION fas_sale_is_public(sale_id text) RETURNS boolean AS $$
  SELECT EXISTS (SELECT 1 FROM "Sale" s WHERE s."id" = sale_id AND s."status" IN ('PUBLISHED', 'ENDED'));
$$ LANGUAGE sql STABLE;

-- Same test the item page uses: a starting bid makes an item an auction whatever its listingType says.
CREATE OR REPLACE FUNCTION fas_item_is_auction_or_has_bids(i "Item") RETURNS boolean AS $$
  SELECT i."listingType" IN ('AUCTION', 'REVERSE_AUCTION') OR COALESCE(i."reverseAuction", false)
    OR COALESCE(i."auctionStartPrice", 0) <> 0 OR i."currentBid" IS NOT NULL
    OR EXISTS (SELECT 1 FROM "Bid" b WHERE b."itemId" = i."id")
    OR EXISTS (SELECT 1 FROM "MaxBidByUser" m WHERE m."itemId" = i."id");
$$ LANGUAGE sql STABLE;

-- Traces that only an item shoppers (or a marketplace) could see leaves behind, for items no longer public.
CREATE OR REPLACE FUNCTION fas_item_has_public_evidence(i "Item") RETURNS boolean AS $$
  SELECT i."listedOnEbayAt" IS NOT NULL OR i."ebayListedAt" IS NOT NULL
    OR i."discogsListedAt" IS NOT NULL OR i."reverbListedAt" IS NOT NULL
    OR EXISTS (SELECT 1 FROM "Favorite" x WHERE x."itemId" = i."id")
    OR EXISTS (SELECT 1 FROM "Bid" x WHERE x."itemId" = i."id")
    OR EXISTS (SELECT 1 FROM "MaxBidByUser" x WHERE x."itemId" = i."id")
    OR EXISTS (SELECT 1 FROM "ItemReservation" x WHERE x."itemId" = i."id")
    OR EXISTS (SELECT 1 FROM "CheckoutAttempt" x WHERE x."itemId" = i."id")
    OR EXISTS (SELECT 1 FROM "Purchase" x WHERE x."itemId" = i."id")
    OR EXISTS (SELECT 1 FROM "ItemWaitlist" x WHERE x."itemId" = i."id")
    OR EXISTS (SELECT 1 FROM "WishlistItem" x WHERE x."itemId" = i."id");
$$ LANGUAGE sql STABLE;

-- Could this item have been public in a sale that is not public now? Only asked until the backfill has finished: from then
-- on every item that was public carries a stamp, so a sale's old publishedAt says nothing about an unstamped item. No for
-- an item created after the triggers arrived, or created after the sale's last change (it cannot have left public since).
CREATE OR REPLACE FUNCTION fas_item_may_predate_stamps(created timestamp, sale_updated timestamp) RETURNS boolean AS $$
  SELECT NOT EXISTS (SELECT 1 FROM "ItemLegendaryHold" h WHERE h."itemId" = '__backfill_done__')
    AND created <= sale_updated
    AND created < COALESCE((SELECT h."heldAt" FROM "ItemLegendaryHold" h WHERE h."itemId" = '__triggers_installed__'), 'infinity');
$$ LANGUAGE sql STABLE;

-- Is, or was, visible to the public.
CREATE OR REPLACE FUNCTION fas_item_was_public(i "Item") RETURNS boolean AS $$
  SELECT (i."saleId" IS NULL AND i."draftStatus" = 'PUBLISHED')
    OR ((i."draftStatus" = 'PUBLISHED' OR i."earlyAccessUntil" IS NOT NULL) AND EXISTS (
          SELECT 1 FROM "Sale" s
           WHERE s."id" = i."saleId" AND (s."status" IN ('PUBLISHED', 'ENDED')
             OR (s."publishedAt" IS NOT NULL AND fas_item_may_predate_stamps(i."createdAt", s."updatedAt")))))
    OR fas_item_has_public_evidence(i);
$$ LANGUAGE sql STABLE;

-- The stamp for an item that was already public when the triggers arrived: keeps a hold still running; a switch-marked
-- item created, marked or sale-published less than 12h ago gets the rest of its hold (not an auction or an item with
-- bids); otherwise "now". GREATEST ignores NULLs.
CREATE OR REPLACE FUNCTION fas_item_existing_stamp(i "Item") RETURNS timestamp AS $$
  SELECT GREATEST(
    now() AT TIME ZONE 'UTC',
    CASE WHEN i."isLegendary" OR i."rarity" = 'LEGENDARY' THEN i."earlyAccessUntil" END,
    CASE WHEN i."rarity" = 'LEGENDARY' THEN i."createdAt" + interval '12 hours' END,
    CASE WHEN i."isLegendary" AND NOT fas_item_is_auction_or_has_bids(i)
         THEN GREATEST(
                i."createdAt" + interval '12 hours',
                i."legendaryPublishedAt" + interval '12 hours',
                (SELECT s."publishedAt" + interval '12 hours' FROM "Sale" s WHERE s."id" = i."saleId"))
    END);
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION fas_item_legendary_hold() RETURNS trigger AS $$
DECLARE
  utc_now timestamp := now() AT TIME ZONE 'UTC';
  is_public boolean;
  was_public boolean := false;
  switched_on boolean := false;
BEGIN
  is_public := NEW."draftStatus" = 'PUBLISHED' AND (NEW."saleId" IS NULL OR fas_sale_is_public(NEW."saleId"));

  IF TG_OP = 'UPDATE' THEN
    was_public := fas_item_was_public(OLD);
    -- An item not stamped yet (existing row) is recorded before this write can take the evidence away.
    IF was_public AND NEW."legendaryVisibleAt" IS NULL THEN
      NEW."legendaryVisibleAt" := fas_item_existing_stamp(OLD);
      IF OLD."isLegendary" OR OLD."rarity" = 'LEGENDARY' THEN
        INSERT INTO "ItemLegendaryHold" ("itemId") VALUES (OLD."id") ON CONFLICT DO NOTHING;
      END IF;
    END IF;
    switched_on := NEW."isLegendary" AND NOT OLD."isLegendary"
      AND OLD."draftStatus" = 'PUBLISHED' AND (OLD."saleId" IS NULL OR fas_sale_is_public(OLD."saleId"));
  END IF;

  IF NOT is_public THEN
    RETURN NEW;
  END IF;

  IF (NEW."isLegendary" OR NEW."rarity" = 'LEGENDARY')
     AND NOT EXISTS (SELECT 1 FROM "ItemLegendaryHold" h WHERE h."itemId" = NEW."id")
     AND (
       (NOT was_public AND NEW."legendaryVisibleAt" IS NULL)
       OR (switched_on AND NEW."status" = 'AVAILABLE' AND NOT fas_item_is_auction_or_has_bids(NEW))
     ) THEN
    NEW."legendaryVisibleAt" := utc_now + interval '12 hours';
    INSERT INTO "ItemLegendaryHold" ("itemId") VALUES (NEW."id") ON CONFLICT DO NOTHING;
  ELSIF NEW."legendaryVisibleAt" IS NULL THEN
    NEW."legendaryVisibleAt" := utc_now;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Items published while their sale was still a draft go public when the sale does. When a sale stops being public, any
-- of its items not stamped yet is stamped as already public.
CREATE OR REPLACE FUNCTION fas_sale_publish_legendary_hold() RETURNS trigger AS $$
DECLARE
  publishing boolean := NEW."status" IN ('PUBLISHED', 'ENDED');
BEGIN
  WITH stamped AS (
    UPDATE "Item" i
       SET "legendaryVisibleAt" = CASE
             WHEN NOT publishing
               OR fas_item_has_public_evidence(i)
               -- before the backfill has finished, a sale that had been public may still hold unstamped items
               OR (OLD."publishedAt" IS NOT NULL AND fas_item_may_predate_stamps(i."createdAt", OLD."updatedAt"))
             THEN fas_item_existing_stamp(i)
             WHEN (i."isLegendary" OR i."rarity" = 'LEGENDARY')
              AND NOT EXISTS (SELECT 1 FROM "ItemLegendaryHold" h WHERE h."itemId" = i."id")
             THEN (now() AT TIME ZONE 'UTC') + interval '12 hours'
             ELSE now() AT TIME ZONE 'UTC' END
     WHERE i."saleId" = NEW."id" AND i."draftStatus" = 'PUBLISHED' AND i."legendaryVisibleAt" IS NULL
    RETURNING i."id", i."isLegendary", i."rarity"
  )
  INSERT INTO "ItemLegendaryHold" ("itemId")
  SELECT "id" FROM stamped WHERE "isLegendary" OR "rarity" = 'LEGENDARY'
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Creating a trigger needs a brief lock that conflicts with writers. Wait at most 3s for it, then let the writers
-- through and try again. Both triggers are one attempt, so a failed attempt releases every lock it took.
DO $$
DECLARE
  attempt int := 0;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  LOOP
    BEGIN
      DROP TRIGGER IF EXISTS "Item_legendary_hold" ON "Item";
      CREATE TRIGGER "Item_legendary_hold"
        BEFORE INSERT OR UPDATE OF "draftStatus", "isLegendary", "rarity", "saleId" ON "Item"
        FOR EACH ROW EXECUTE FUNCTION fas_item_legendary_hold();

      DROP TRIGGER IF EXISTS "Sale_publish_legendary_hold" ON "Sale";
      CREATE TRIGGER "Sale_publish_legendary_hold"
        AFTER UPDATE OF "status" ON "Sale"
        FOR EACH ROW
        WHEN ((OLD."status" IN ('PUBLISHED', 'ENDED')) IS DISTINCT FROM (NEW."status" IN ('PUBLISHED', 'ENDED')))
        EXECUTE FUNCTION fas_sale_publish_legendary_hold();
      EXIT;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      attempt := attempt + 1;
      IF attempt >= 40 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(2);
    END;
  END LOOP;
END $$;
