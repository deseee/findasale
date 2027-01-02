-- When a site was last searched for an email address and had none for us (services/emailDiscoveryService.ts), so the same
-- 7,200 sites aren't read again every night. Additive, no default, no rewrite of the table.
-- ROLLBACK: ALTER TABLE "DomainFetchState" DROP COLUMN "emailLookupAt";
ALTER TABLE "DomainFetchState" ADD COLUMN IF NOT EXISTS "emailLookupAt" TIMESTAMP(3);
