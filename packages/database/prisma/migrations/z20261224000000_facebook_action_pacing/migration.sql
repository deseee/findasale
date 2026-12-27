-- Facebook action pacing: per-organizer limits/slot and the permit/result log.
CREATE TABLE "OrganizerFacebookPacing" (
    "organizerId" TEXT NOT NULL,
    "dailyActionCap" INTEGER,
    "dailyReplyCap" INTEGER,
    "nextAllowedAt" TIMESTAMP(3),
    "groupLeft" INTEGER NOT NULL DEFAULT 0,
    "replyDay" TEXT,
    "replyCount" INTEGER NOT NULL DEFAULT 0,
    "removalsPendingAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganizerFacebookPacing_pkey" PRIMARY KEY ("organizerId")
);

CREATE TABLE "FacebookActionLog" (
    "id" TEXT NOT NULL,
    "organizerId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "browserId" TEXT,
    "permitted" BOOLEAN NOT NULL DEFAULT false,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FacebookActionLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "FacebookActionLog_organizerId_createdAt_idx" ON "FacebookActionLog"("organizerId", "createdAt");
CREATE INDEX "FacebookActionLog_organizerId_itemId_action_idx" ON "FacebookActionLog"("organizerId", "itemId", "action");
