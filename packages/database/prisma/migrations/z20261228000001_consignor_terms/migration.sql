-- Consignor terms that stay with each item, and confirmed changes of payout account. Additive: nullable columns and two
-- new tables. Item gets a plain column with no foreign key or index, so the change to that table is instant.
--
-- ConsignorTerms: one row per set of terms a consignor's items came in under (rate, price bands, and the agreement text
-- and time when the consignor accepted them). Item.consignorTermsId points at the row; NULL means the consignor's
-- current terms.
-- ConsignorPayoutAccountChange: a new payout account that waits for confirmation. "pendingKey" is the consignor id while
-- it waits (so there is at most one) and NULL afterwards.
ALTER TABLE "Consignor" ADD COLUMN IF NOT EXISTS "currentTermsId" TEXT;
ALTER TABLE "Consignor" ADD COLUMN IF NOT EXISTS "termsAskedAt" TIMESTAMP(3);
ALTER TABLE "Consignor" ADD COLUMN IF NOT EXISTS "squareConfirmedAccountId" TEXT;
ALTER TABLE "Consignor" ADD COLUMN IF NOT EXISTS "previousEmail" TEXT;
ALTER TABLE "Consignor" ADD COLUMN IF NOT EXISTS "emailChangedAt" TIMESTAMP(3);
ALTER TABLE "Item" ADD COLUMN IF NOT EXISTS "consignorTermsId" TEXT;

CREATE TABLE IF NOT EXISTS "ConsignorTerms" (
    "id" TEXT NOT NULL,
    "consignorId" TEXT NOT NULL,
    "commissionRate" DECIMAL(5,2) NOT NULL,
    "useTieredCommission" BOOLEAN NOT NULL DEFAULT false,
    "tiers" JSONB,
    "agreementVersion" INTEGER,
    "agreementText" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConsignorTerms_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ConsignorTerms_consignorId_createdAt_idx" ON "ConsignorTerms"("consignorId", "createdAt");

CREATE TABLE IF NOT EXISTS "ConsignorPayoutAccountChange" (
    "id" TEXT NOT NULL,
    "consignorId" TEXT NOT NULL,
    "pendingKey" TEXT,
    "source" TEXT NOT NULL,
    "squareAccountId" TEXT NOT NULL,
    "squareOnboarded" BOOLEAN NOT NULL DEFAULT false,
    "squareAccessTokenEncrypted" TEXT,
    "squareRefreshTokenEncrypted" TEXT,
    "squareTokenExpiresAt" TIMESTAMP(3),
    "codeHash" TEXT,
    "codeSentAt" TIMESTAMP(3),
    "codeExpiresAt" TIMESTAMP(3),
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),
    "confirmedBy" TEXT,
    "confirmedByUserId" TEXT,

    CONSTRAINT "ConsignorPayoutAccountChange_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ConsignorPayoutAccountChange_pendingKey_key" ON "ConsignorPayoutAccountChange"("pendingKey");
CREATE UNIQUE INDEX IF NOT EXISTS "ConsignorPayoutAccountChange_codeHash_key" ON "ConsignorPayoutAccountChange"("codeHash");
CREATE INDEX IF NOT EXISTS "ConsignorPayoutAccountChange_consignorId_idx" ON "ConsignorPayoutAccountChange"("consignorId");

DO $$
BEGIN
    ALTER TABLE "ConsignorTerms" ADD CONSTRAINT "ConsignorTerms_consignorId_fkey" FOREIGN KEY ("consignorId") REFERENCES "Consignor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
    ALTER TABLE "ConsignorPayoutAccountChange" ADD CONSTRAINT "ConsignorPayoutAccountChange_consignorId_fkey" FOREIGN KEY ("consignorId") REFERENCES "Consignor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
