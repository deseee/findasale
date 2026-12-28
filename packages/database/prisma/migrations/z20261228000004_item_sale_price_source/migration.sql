-- Where a sold price came from, and which marketplace order it belongs to. And when
-- the marketplace cancelled that order. Three empty columns. No data changes.
ALTER TABLE "ItemSaleRecord" ADD COLUMN IF NOT EXISTS "priceSource" TEXT;
ALTER TABLE "ItemSaleRecord" ADD COLUMN IF NOT EXISTS "orderKey" TEXT;
ALTER TABLE "ItemSaleRecord" ADD COLUMN IF NOT EXISTS "orderCanceledAt" TIMESTAMP(3);
CREATE UNIQUE INDEX IF NOT EXISTS "ItemSaleRecord_orderKey_key" ON "ItemSaleRecord"("orderKey");
