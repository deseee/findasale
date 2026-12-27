-- One row per automatic quarantine action, with its reasons and what to put back. Additive: no existing table changes.
CREATE TABLE "QuarantineAction" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "kind" TEXT NOT NULL,
    "userId" TEXT,
    "source" TEXT,
    "score" INTEGER NOT NULL,
    "reasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "undo" JSONB,
    "expiresAt" TIMESTAMP(3),
    "releasedAt" TIMESTAMP(3),
    "releasedById" TEXT,

    CONSTRAINT "QuarantineAction_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "QuarantineAction_kind_expiresAt_idx" ON "QuarantineAction"("kind", "expiresAt");
CREATE INDEX "QuarantineAction_userId_createdAt_idx" ON "QuarantineAction"("userId", "createdAt");
CREATE INDEX "QuarantineAction_source_idx" ON "QuarantineAction"("source");
