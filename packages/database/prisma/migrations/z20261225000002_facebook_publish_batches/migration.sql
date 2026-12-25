-- New Facebook listings in batches with breaks: the adjustable batch size and the batch in progress.
ALTER TABLE "OrganizerFacebookPacing" ADD COLUMN "publishBatchSize" INTEGER;
ALTER TABLE "OrganizerFacebookPacing" ADD COLUMN "publishBatchLeft" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OrganizerFacebookPacing" ADD COLUMN "publishBatchStartedAt" TIMESTAMP(3);
ALTER TABLE "OrganizerFacebookPacing" ADD COLUMN "publishLastAt" TIMESTAMP(3);
ALTER TABLE "OrganizerFacebookPacing" ADD COLUMN "publishNextAt" TIMESTAMP(3);
