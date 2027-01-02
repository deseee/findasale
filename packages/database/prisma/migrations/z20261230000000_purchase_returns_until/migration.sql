-- Until when a return of this purchase could be asked for under the dates its sale had then. Written only when that sale gets
-- new dates afterwards, so a later end opens no window again. One empty column. No data changes.
ALTER TABLE "Purchase" ADD COLUMN IF NOT EXISTS "returnsUntil" TIMESTAMP(3);
