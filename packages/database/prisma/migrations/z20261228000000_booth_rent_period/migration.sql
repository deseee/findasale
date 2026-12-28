-- Booth rent for part of a month. Additive: two nullable columns.
-- VendorBooth.rentAutoPaySince: when the vendor's current run of automatic rent payment began.
-- VendorBoothFeeCharge.coversFrom: first day the amount covers; NULL means the whole period (from periodStart).
ALTER TABLE "VendorBooth" ADD COLUMN IF NOT EXISTS "rentAutoPaySince" TIMESTAMP(3);
ALTER TABLE "VendorBoothFeeCharge" ADD COLUMN IF NOT EXISTS "coversFrom" TIMESTAMP(3);

-- When an earlier card was saved was not recorded, so those booths count from today.
UPDATE "VendorBooth" SET "rentAutoPaySince" = CURRENT_TIMESTAMP
WHERE "vendorSquareCardId" IS NOT NULL AND "rentAutoPaySince" IS NULL;
