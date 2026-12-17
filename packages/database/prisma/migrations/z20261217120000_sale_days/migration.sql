-- Per-day open/close windows for multi-day sales (2026-12-17).
-- Additive only: a new table, nothing existing changes. Written idempotently so it is safe to
-- apply by hand (prisma db execute) and then mark applied with prisma migrate resolve.
CREATE TABLE IF NOT EXISTS "SaleDay" (
    "id" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SaleDay_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "SaleDay_saleId_startsAt_idx" ON "SaleDay"("saleId", "startsAt");

DO $$
BEGIN
    ALTER TABLE "SaleDay" ADD CONSTRAINT "SaleDay_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
