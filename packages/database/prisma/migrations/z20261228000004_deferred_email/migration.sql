-- Mail held back by the daily bulk email budget, sent on a later day.
CREATE TABLE "DeferredEmail" (
    "id" TEXT NOT NULL,
    "toEmail" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeferredEmail_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DeferredEmail_status_createdAt_idx" ON "DeferredEmail"("status", "createdAt");
