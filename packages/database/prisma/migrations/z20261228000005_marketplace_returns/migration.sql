-- Canceled and returned marketplace orders, and marketplace sales that fit no item here. Additive only.
ALTER TABLE "ItemSaleRecord" ADD COLUMN "orderState" TEXT;
ALTER TABLE "ItemSaleRecord" ADD COLUMN "orderNote" TEXT;
ALTER TABLE "ItemSaleRecord" ADD COLUMN "notSellableAt" TIMESTAMP(3);

CREATE TABLE "UnmatchedSale" (
    "id" TEXT NOT NULL,
    "organizerId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "saleKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "price" DECIMAL(10,2),
    "soldAt" TIMESTAMP(3),
    "dismissedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnmatchedSale_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "UnmatchedSale_organizerId_saleKey_key" ON "UnmatchedSale"("organizerId", "saleKey");
CREATE INDEX "UnmatchedSale_organizerId_dismissedAt_idx" ON "UnmatchedSale"("organizerId", "dismissedAt");
ALTER TABLE "UnmatchedSale" ADD CONSTRAINT "UnmatchedSale_organizerId_fkey" FOREIGN KEY ("organizerId") REFERENCES "Organizer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
