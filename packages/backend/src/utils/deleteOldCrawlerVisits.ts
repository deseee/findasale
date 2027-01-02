import type { PrismaClient } from '@prisma/client';

/**
 * Deletes the crawler visits from before `cutoff`, a piece at a time, so no single statement holds its locks and the disk
 * for seconds. One DELETE for the night took up to 2 s (Sentry FINDASALE-NODEJS-A7).
 */
export async function deleteOldCrawlerVisits(
  db: Pick<PrismaClient, '$executeRaw'>,
  cutoff: Date,
  pieceSize = 1000,
): Promise<{ count: number }> {
  let count = 0;
  for (;;) {
    const deleted = await db.$executeRaw`
      DELETE FROM "CrawlerVisit"
      WHERE id IN (SELECT id FROM "CrawlerVisit" WHERE "createdAt" < ${cutoff} ORDER BY "createdAt" LIMIT ${pieceSize})`;
    count += deleted;
    if (deleted < pieceSize) return { count };
  }
}
