-- Stamps Item.legendaryVisibleAt on existing items (see z20261229000001). Only items that are or were public are
-- stamped: an item in a never-published sale keeps a null value and gets its hold when the sale is published.
--
-- Safe on a live database: 500 rows per transaction, only rows nobody else has locked (SKIP LOCKED), so it cannot
-- deadlock a writer or make one wait for more than one batch. Re-runnable: stamped rows are skipped.
-- One pass by primary key: each item is tested once; only rows locked at that moment are tried again at the end.
-- THIS FILE MUST STAY ONE STATEMENT. COMMIT inside DO only works when the statement is not inside a transaction, and
-- Postgres wraps a multi-statement migration script in one.
DO $$
DECLARE
  batch text[];
  taken text[];
  deferred text[] := '{}';
  last_id text := '';
  waits int := 0;
BEGIN
  COMMIT; -- fails here, on any database, if this ever ends up inside a transaction
  LOOP
    SELECT array_agg(b."id" ORDER BY b."id") INTO batch FROM (
      SELECT i."id" FROM "Item" i
       WHERE i."id" > last_id AND i."legendaryVisibleAt" IS NULL /*SCOPE*/
       ORDER BY i."id"
       LIMIT 500) b;

    IF batch IS NOT NULL THEN
      last_id := batch[array_upper(batch, 1)];
    ELSE
      EXIT WHEN cardinality(deferred) = 0;
      -- rows another transaction had locked: wait for them (up to 5 minutes in all)
      waits := waits + 1;
      IF waits > 600 THEN
        RAISE EXCEPTION 'legendary hold backfill: rows stayed locked; run the migration again';
      END IF;
      PERFORM pg_sleep(0.5);
      batch := deferred;
      deferred := '{}';
    END IF;

    SELECT COALESCE(array_agg(l."id"), '{}') INTO taken FROM (
      SELECT i."id" FROM "Item" i
       WHERE i."id" = ANY(batch) AND i."legendaryVisibleAt" IS NULL
         FOR UPDATE SKIP LOCKED) l;

    WITH stamped AS (
      UPDATE "Item" i
         SET "legendaryVisibleAt" = fas_item_existing_stamp(i)
       WHERE i."id" = ANY(taken) AND fas_item_was_public(i)
      RETURNING i."id", i."isLegendary", i."rarity"
    )
    INSERT INTO "ItemLegendaryHold" ("itemId")
    SELECT "id" FROM stamped WHERE "isLegendary" OR "rarity" = 'LEGENDARY'
    ON CONFLICT DO NOTHING;

    deferred := deferred || ARRAY(
      SELECT i."id" FROM "Item" i
       WHERE i."id" = ANY(batch) AND i."legendaryVisibleAt" IS NULL AND NOT (i."id" = ANY(taken)));
    COMMIT;
  END LOOP;

  -- Items that already carried a value before this change. No Item row is locked here.
  INSERT INTO "ItemLegendaryHold" ("itemId")
  SELECT i."id" FROM "Item" i
   WHERE i."legendaryVisibleAt" IS NOT NULL AND (i."isLegendary" OR i."rarity" = 'LEGENDARY') /*SCOPE*/
  ON CONFLICT DO NOTHING;

  INSERT INTO "ItemLegendaryHold" ("itemId") VALUES ('__backfill_done__') ON CONFLICT DO NOTHING;
END $$;
