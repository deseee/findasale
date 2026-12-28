-- Booth terms: a raised market share waits for the vendor, and rent is counted and followed up by day.
-- Additive: nullable columns and one new, empty table. No data changes.

-- VendorBooth: a raise of revenueSharePercent that has not started yet.
ALTER TABLE "VendorBooth" ADD COLUMN IF NOT EXISTS "pendingRevenueSharePercent" DOUBLE PRECISION;
ALTER TABLE "VendorBooth" ADD COLUMN IF NOT EXISTS "pendingRevenueShareSetAt" TIMESTAMP(3);
ALTER TABLE "VendorBooth" ADD COLUMN IF NOT EXISTS "pendingRevenueShareStartsAt" TIMESTAMP(3);
ALTER TABLE "VendorBooth" ADD COLUMN IF NOT EXISTS "pendingRevenueShareTriedAt" TIMESTAMP(3);

-- VendorBoothFeeCharge: what the current payment attempt sent, which notices went out, and payment by hand.
ALTER TABLE "VendorBoothFeeCharge" ADD COLUMN IF NOT EXISTS "attemptStartedAt" TIMESTAMP(3);
ALTER TABLE "VendorBoothFeeCharge" ADD COLUMN IF NOT EXISTS "attemptCardId" TEXT;
ALTER TABLE "VendorBoothFeeCharge" ADD COLUMN IF NOT EXISTS "attemptLocationId" TEXT;
ALTER TABLE "VendorBoothFeeCharge" ADD COLUMN IF NOT EXISTS "laterChargeNoticeAt" TIMESTAMP(3);
ALTER TABLE "VendorBoothFeeCharge" ADD COLUMN IF NOT EXISTS "unpaidNoticeAt" TIMESTAMP(3);
ALTER TABLE "VendorBoothFeeCharge" ADD COLUMN IF NOT EXISTS "noticeTriedAt" TIMESTAMP(3);
ALTER TABLE "VendorBoothFeeCharge" ADD COLUMN IF NOT EXISTS "paidByHandAt" TIMESTAMP(3);

-- One row per change of a booth's monthly rent, so each day can count at the rent of that day.
CREATE TABLE IF NOT EXISTS "VendorBoothRentChange" (
    "id" TEXT NOT NULL,
    "vendorBoothId" TEXT NOT NULL,
    "oldFeeCents" INTEGER NOT NULL,
    "newFeeCents" INTEGER NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "VendorBoothRentChange_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "VendorBoothRentChange_vendorBoothId_changedAt_idx" ON "VendorBoothRentChange"("vendorBoothId", "changedAt");

DO $$
BEGIN
    ALTER TABLE "VendorBoothRentChange" ADD CONSTRAINT "VendorBoothRentChange_vendorBoothId_fkey" FOREIGN KEY ("vendorBoothId") REFERENCES "VendorBooth"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
