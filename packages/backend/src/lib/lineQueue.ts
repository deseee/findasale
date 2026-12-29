/**
 * Virtual line membership rules, shared by Start Line, Join Line and sale check-in (2026-12-29).
 *
 * Nobody who is in today's line, or who checked in today, is dropped or moved. Each day of a multi-day sale has its
 * own line: entries last touched on an earlier day are ignored (not deleted, so attendance history stays), numbering
 * starts again, and the shopper can join again. "Day" is the calendar day at the sale. Nothing is stale on or before
 * the sale's first day, so shoppers who joined ahead of the sale keep their places.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { datesAreDayOnly, saleTimeZone } from '../utils/saleTimeZone';
import { saleHasProFeatures, SaleEntitlementFields } from './saleProFeatures';

export interface LineSale {
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  state?: string | null;
  sourceName?: string | null;
  isOngoing?: boolean | null;
}

const dayIn = (value: Date | string, timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));

export function lineDay(sale: LineSale, organizerTimeZone?: string | null, now: Date = new Date()) {
  const timeZone = saleTimeZone(sale.state ?? null, organizerTimeZone);
  const today = dayIn(now, timeZone);
  let laterDay = false;
  if (sale.startDate) {
    const dayOnly =
      !!sale.endDate &&
      datesAreDayOnly({ startDate: sale.startDate, endDate: sale.endDate, sourceName: sale.sourceName ?? null });
    laterDay = today > dayIn(sale.startDate, dayOnly ? 'UTC' : timeZone);
  }
  return {
    isToday: (value: Date | string | null | undefined): boolean => !!value && dayIn(value, timeZone) === today,
    /** True only on a later sale day, for something last touched before today. */
    isFromEarlierDay: (value: Date | string | null | undefined): boolean =>
      laterDay && !!value && dayIn(value, timeZone) < today,
    /** The entries that make up today's line. */
    current<T extends { updatedAt?: Date | string | null }>(entries: T[]): T[] {
      return entries.filter((e) => !this.isFromEarlierDay(e.updatedAt));
    },
  };
}

export type LineDay = ReturnType<typeof lineDay>;

/** True once the sale is over. Permanent storefronts never end. */
export function saleIsOver(sale: LineSale, organizerTimeZone?: string | null, now: Date = new Date()): boolean {
  if (sale.isOngoing || !sale.endDate) return false;
  const dayOnly =
    !!sale.startDate &&
    datesAreDayOnly({ startDate: sale.startDate, endDate: sale.endDate, sourceName: sale.sourceName ?? null });
  if (!dayOnly) return now > new Date(sale.endDate);
  return dayIn(now, saleTimeZone(sale.state ?? null, organizerTimeZone)) > dayIn(sale.endDate, 'UTC');
}

/**
 * Why a shopper may not join this sale's line, or null when they may. Drafts, cancelled, deleted and ended sales
 * have no line, and neither does a sale whose organizer's plan does not include it (nobody could run it).
 */
export function lineJoinBlock(
  sale: LineSale & SaleEntitlementFields & { status: string; deletedAt?: Date | null },
  organizer: { id: string; subscriptionTier?: string | null; timezone?: string | null } | null | undefined
): { status: number; message: string } | null {
  if (sale.deletedAt) return { status: 404, message: 'Sale not found' };
  if (sale.status !== 'PUBLISHED') return { status: 400, message: 'Line is not open for this sale' };
  if (saleIsOver(sale, organizer?.timezone)) return { status: 400, message: 'This sale has ended' };
  if (!saleHasProFeatures(sale, organizer)) return { status: 400, message: 'This sale does not use a virtual line' };
  return null;
}

/** Serializes position assignment for one sale, so two scans at once cannot get the same number. */
export function withLineLock<T>(saleId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`line:${saleId}`}))`;
      // The extended client's transaction type differs only nominally from Prisma.TransactionClient.
      return fn(tx as unknown as Prisma.TransactionClient);
    },
    { maxWait: 10000, timeout: 20000 }
  );
}

/** The number after the last one handed out in today's line. Call inside withLineLock. */
export async function nextPosition(tx: Prisma.TransactionClient, saleId: string, day: LineDay): Promise<number> {
  const entries = day.current(await tx.lineEntry.findMany({ where: { saleId } }));
  return entries.reduce((max, e) => Math.max(max, e.position), 0) + 1;
}

/**
 * Puts a shopper in today's line unless they already hold a place in it. A shopper who left, or whose entry is from
 * an earlier day, goes to the end. Call inside withLineLock.
 */
export async function ensureInLine(tx: Prisma.TransactionClient, saleId: string, userId: string, day: LineDay) {
  const existing = await tx.lineEntry.findUnique({ where: { saleId_userId: { saleId, userId } } });
  const stale = !!existing && day.isFromEarlierDay(existing.updatedAt);
  if (existing && !stale && existing.status !== 'CANCELLED') return { entry: existing, added: false, leftToday: false };

  const position = await nextPosition(tx, saleId, day);
  const entry = existing
    ? await tx.lineEntry.update({ where: { id: existing.id }, data: { position, status: 'WAITING' } })
    : await tx.lineEntry.create({ data: { saleId, userId, position, status: 'WAITING' } });
  // leftToday: they left (or were removed) today and are coming back.
  return { entry, added: true, leftToday: !!existing && !stale };
}
