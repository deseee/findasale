-- Stamps Item.legendaryVisibleAt on existing items (see z20261229000001). Only items that are or were public are
-- stamped: an item in a never-published sale keeps a null value and gets its hold when the sale is published.
--
-- Safe on a live database: 500 rows per transaction, only rows nobody else has locked (SKIP LOCKED), so it cannot
-- deadlock a writer or make one wait for more than one batch. Re-runnable: stamped rows are skipped.
-- THIS FILE MUST STAY ONE STATEMENT. COMMIT inside DO only works when the statement is not inside a transaction, and
-- Postgres wraps a multi-statement migration script in one.
DO $$
DECLARE
  stamped_count int;
  waits int := 0;
BEGIN
  COMMIT; -- fails here, on any database, if this ever ends up inside a transaction
  LOOP
    WITH batch AS (
      SELECT i."id" FROM "Item" i
       WHERE i."legendaryVisibleAt" IS NULL AND fas_item_was_public(i) /*SCOPE*/
       LIMIT 500
         FOR UPDATE OF i SKIP LOCKED
    ), stamped AS (
      UPDATE "Item" i
         SET "legendaryVisibleAt" = fas_item_existing_stamp(i)
        FROM batch
       WHERE i."id" = batch."id"
      RETURNING i."id", i."isLegendary", i."rarity"
    ), recorded AS (
      INSERT INTO "ItemLegendaryHold" ("itemId")
      SELECT "id" FROM stamped WHERE "isLegendary" OR "rarity" = 'LEGENDARY'
      ON CONFLICT DO NOTHING
    )
    SELECT count(*) INTO stamped_count FROM stamped;
    COMMIT;

    IF stamped_count = 0 THEN
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM "Item" i WHERE i."legendaryVisibleAt" IS NULL AND fas_item_was_public(i) /*SCOPE*/);
      -- what is left is locked by another transaction: wait for it (up to 5 minutes in all)
      waits := waits + 1;
      IF waits > 600 THEN
        RAISE EXCEPTION 'legendary hold backfill: rows stayed locked; run the migration again';
      END IF;
      PERFORM pg_sleep(0.5);
    END IF;
  END LOOP;

  -- Items that already carried a value before this change. No Item row is locked here.
  INSERT INTO "ItemLegendaryHold" ("itemId")
  SELECT i."id" FROM "Item" i
   WHERE i."legendaryVisibleAt" IS NOT NULL AND (i."isLegendary" OR i."rarity" = 'LEGENDARY') /*SCOPE*/
  ON CONFLICT DO NOTHING;

  INSERT INTO "ItemLegendaryHold" ("itemId") VALUES ('__backfill_done__') ON CONFLICT DO NOTHING;
END $$;
