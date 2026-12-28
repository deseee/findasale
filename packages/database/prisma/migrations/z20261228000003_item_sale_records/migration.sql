-- Where, when and for how much an item sold outside FindA.Sale's own checkout. One new, empty table. No data changes.
CREATE TABLE IF NOT EXISTS "ItemSaleRecord" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "channel" TEXT,
    "soldAt" TIMESTAMP(3),
    "soldAtBasis" TEXT,
    "soldPrice" DECIMAL(10,2),
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "source" TEXT NOT NULL,
    "externalKey" TEXT,
    "voidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ItemSaleRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ItemSaleRecord_externalKey_key" ON "ItemSaleRecord"("externalKey");
CREATE INDEX IF NOT EXISTS "ItemSaleRecord_itemId_idx" ON "ItemSaleRecord"("itemId");

DO $$
BEGIN
    ALTER TABLE "ItemSaleRecord" ADD CONSTRAINT "ItemSaleRecord_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
