/**
 * "Nobody could confirm this sale's dates" (Sale.scrapedMetadata.dateUnconfirmed, set at import). Lists send it as a flat
 * `dateUnconfirmed: true` so a card can show "Check date with organizer" without loading or sending the scraper payload.
 */
import { prisma } from './prisma';

export function isDateUnconfirmed(scrapedMetadata: unknown): boolean {
  return (scrapedMetadata as { dateUnconfirmed?: unknown } | null | undefined)?.dateUnconfirmed === true;
}

/** For lists that do not select scrapedMetadata: one narrow query marks the unconfirmed ones. A failure leaves them unmarked. */
export async function markDateUnconfirmed<T extends object>(sales: T[]): Promise<(T & { dateUnconfirmed?: true })[]> {
  if (sales.length === 0) return sales;
  // Gated sales are loosely typed; every one carries its id
  const idOf = (sale: T) => (sale as { id: string }).id;
  try {
    const rows = await prisma.sale.findMany({
      where: { id: { in: sales.map(idOf) }, scrapedMetadata: { path: ['dateUnconfirmed'], equals: true } },
      select: { id: true, scrapedMetadata: true },
    });
    const flagged = new Set(rows.filter((r) => isDateUnconfirmed(r.scrapedMetadata)).map((r) => r.id));
    return sales.map((s) => (flagged.has(idOf(s)) ? { ...s, dateUnconfirmed: true as const } : s));
  } catch (error) {
    console.error('[dateUnconfirmed] lookup failed:', error instanceof Error ? error.message : error);
    return sales;
  }
}
