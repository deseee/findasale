/**
 * Consignor terms: the share a consignor gets, kept with each item (2026-12-28).
 *
 * An item is paid at the terms it was brought in under. Item.consignorTermsId points at a ConsignorTerms row (rate, or
 * the price bands when tiered). Every route that gives an item a consignor sets it with ensureCurrentTermsId; an item
 * without one uses the consignor's current terms.
 *
 * Two sets of terms can exist side by side on a consignor:
 *  - OFFERED: Consignor.commissionRate / useTieredCommission (and the workspace's price bands). What the organizer set.
 *  - CURRENT: Consignor.currentTermsId. What new items come in under. Null means the offered terms.
 * When the organizer changes the offer, a consignor who has accepted an agreement stays on the terms they accepted, for
 * new items too, until they accept the change. A consignor who never accepted anything has no earlier agreement to keep,
 * so the change counts for their new items right away. Either way items already here keep the terms they came in under.
 *
 * The share itself is worked out in one place, calculateConsignorPayout (commissionCalcService.ts), which reads these rows.
 * Asking a consignor to accept, and recording it, is in consignorTermsAcceptance.ts.
 */
import { createHash } from 'crypto';
import { Decimal } from '@prisma/client/runtime/library';

// Loose on purpose, like consignorLedgerService.LedgerDb: the extended client, a transaction client or a test double.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** One price band as stored on ConsignorTerms.tiers: 2-decimal strings, so nothing drifts in JSON. */
export interface TermsTier {
  minPrice: string;
  maxPrice: string | null;
  consignorRate: string;
}

export interface TermsFigures {
  commissionRate: Decimal;
  /** Price bands, low to high. Empty means the flat rate applies (also for a tiered consignor without any bands). */
  tiers: TermsTier[];
}

const money2 = (v: unknown) => new Decimal(v as any).toFixed(2);

/** Price band rows (CommissionTier) or stored JSON, as TermsTier. */
export function toTermsTiers(rows: unknown): TermsTier[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((t: any) => ({
    minPrice: money2(t.minPrice),
    maxPrice: t.maxPrice === null || t.maxPrice === undefined ? null : money2(t.maxPrice),
    consignorRate: money2(t.consignorRate),
  }));
}

/** The figures of a stored ConsignorTerms row. */
export function figuresOfTermsRow(row: { commissionRate: unknown; useTieredCommission?: boolean | null; tiers?: unknown }): TermsFigures {
  return { commissionRate: new Decimal(row.commissionRate as any), tiers: row.useTieredCommission ? toTermsTiers(row.tiers) : [] };
}

/** Short fingerprint of what the consignor is paid. Two sets of terms with the same key pay the same. */
export function termsKey(f: TermsFigures): string {
  const parts = f.tiers.length
    ? f.tiers.map((t) => `${t.minPrice}-${t.maxPrice ?? ''}:${t.consignorRate}`)
    : [money2(f.commissionRate)];
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

const plainRate = (v: unknown) => `${new Decimal(v as any).toNumber()}%`;
const plainPrice = (v: string) => `$${v.replace(/\.00$/, '')}`;

/** "70%", or "50% (items under $100), 60% ($100 up to $500) or 75% ($500 and up)". */
export function describeTerms(f: TermsFigures): string {
  if (!f.tiers.length) return plainRate(f.commissionRate);
  const parts = f.tiers.map((t) => {
    if (t.maxPrice === null) return Number(t.minPrice) === 0 ? plainRate(t.consignorRate) : `${plainRate(t.consignorRate)} (${plainPrice(t.minPrice)} and up)`;
    if (Number(t.minPrice) === 0) return `${plainRate(t.consignorRate)} (items under ${plainPrice(t.maxPrice)})`;
    return `${plainRate(t.consignorRate)} (${plainPrice(t.minPrice)} up to ${plainPrice(t.maxPrice)})`;
  });
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`;
}

async function loadLadder(db: Db, workspaceId: string): Promise<TermsTier[]> {
  return toTermsTiers(await db.commissionTier.findMany({ where: { workspaceId }, orderBy: { minPrice: 'asc' } }));
}

/** The terms the organizer has set on the consignor right now. */
export async function offeredFigures(
  db: Db,
  consignor: { workspaceId: string; commissionRate: unknown; useTieredCommission?: boolean | null }
): Promise<TermsFigures> {
  return {
    commissionRate: new Decimal(consignor.commissionRate as any),
    tiers: consignor.useTieredCommission ? await loadLadder(db, consignor.workspaceId) : [],
  };
}

export const TERMS_SELECT = {
  id: true,
  workspaceId: true,
  commissionRate: true,
  useTieredCommission: true,
  currentTermsId: true,
  agreementAcceptedAt: true,
} as const;

export const termsRowData = (consignorId: string, f: TermsFigures) => ({
  consignorId,
  commissionRate: f.commissionRate,
  useTieredCommission: f.tiers.length > 0,
  ...(f.tiers.length ? { tiers: f.tiers } : {}),
});

/**
 * The id of the terms an item brought in now comes in under. Creates the row from the consignor's own figures the first
 * time it is needed. Safe to run twice at once: the first writer wins and the other one reads its row.
 */
export async function ensureCurrentTermsId(db: Db, consignorId: string): Promise<string> {
  const consignor = await db.consignor.findUnique({ where: { id: consignorId }, select: TERMS_SELECT });
  if (!consignor) throw new Error('Consignor not found');
  if (consignor.currentTermsId) return consignor.currentTermsId;

  const row = await db.consignorTerms.create({
    data: termsRowData(consignorId, await offeredFigures(db, consignor)),
    select: { id: true },
  });
  const claimed = await db.consignor.updateMany({
    where: {
      id: consignorId,
      currentTermsId: null,
      commissionRate: consignor.commissionRate,
      useTieredCommission: consignor.useTieredCommission,
    },
    data: { currentTermsId: row.id },
  });
  if (claimed.count === 0) {
    const fresh = await db.consignor.findUnique({ where: { id: consignorId }, select: { currentTermsId: true } });
    if (fresh?.currentTermsId) return fresh.currentTermsId;
  }
  return row.id;
}

/**
 * One change of terms at a time. NO KEY, so a sale that adds an item for this consignor in the meantime (its foreign key
 * takes a share lock on this row) does not wait here, and cannot deadlock with keepTermsOnItems.
 */
export async function lockConsignor(tx: Db, consignorId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Consignor" WHERE "id" = ${consignorId} FOR NO KEY UPDATE`;
}

/**
 * Writes the current terms on the consignor's items that have none yet, so a change cannot reach them. Raw SQL so
 * Item.updatedAt stays as it is: the ledger falls back to it for the sold date.
 */
export async function keepTermsOnItems(tx: Db, consignorId: string): Promise<void> {
  const termsId = await ensureCurrentTermsId(tx, consignorId);
  await tx.$executeRaw`
    UPDATE "Item" SET "consignorTermsId" = ${termsId}
    WHERE "consignorId" = ${consignorId}
      AND ("consignorTermsId" IS NULL OR NOT EXISTS (
        SELECT 1 FROM "ConsignorTerms" t WHERE t."id" = "Item"."consignorTermsId" AND t."consignorId" = "Item"."consignorId"
      ))`;
}

export interface OfferedChange {
  commissionRate?: Decimal;
  useTieredCommission?: boolean;
}

/**
 * Call inside the transaction that changes a consignor's rate or tier setting, BEFORE that write. Returns the extra
 * columns to write with it and whether the terms really change (saving the same figures again changes nothing).
 */
export async function prepareTermsChange(
  tx: Db,
  consignorId: string,
  change: OfferedChange
): Promise<{ changed: boolean; data: Record<string, unknown> }> {
  await lockConsignor(tx, consignorId);
  const before = await tx.consignor.findUnique({ where: { id: consignorId }, select: TERMS_SELECT });
  if (!before) return { changed: false, data: {} };
  const after = {
    workspaceId: before.workspaceId,
    commissionRate: change.commissionRate ?? before.commissionRate,
    useTieredCommission: change.useTieredCommission ?? before.useTieredCommission,
  };
  if (termsKey(await offeredFigures(tx, before)) === termsKey(await offeredFigures(tx, after))) return { changed: false, data: {} };

  await keepTermsOnItems(tx, consignorId);
  return { changed: true, data: { termsAskedAt: null, ...(before.agreementAcceptedAt ? {} : { currentTermsId: null }) } };
}

/**
 * Call inside the transaction that replaces a workspace's price bands, BEFORE that write. A new set of bands is a
 * change of terms for every tiered consignor. Returns the consignors to ask.
 */
export async function prepareLadderChange(tx: Db, workspaceId: string, next: unknown): Promise<string[]> {
  const flat = new Decimal(0);
  const before = await loadLadder(tx, workspaceId);
  if (before.length && termsKey({ commissionRate: flat, tiers: before }) === termsKey({ commissionRate: flat, tiers: toTermsTiers(next) })) return [];
  const consignors: Array<{ id: string; agreementAcceptedAt: Date | null; archivedAt: Date | null }> = await tx.consignor.findMany({
    where: { workspaceId, useTieredCommission: true },
    select: { id: true, agreementAcceptedAt: true, archivedAt: true },
    orderBy: { id: 'asc' },
  });
  for (const c of consignors) {
    await lockConsignor(tx, c.id);
    await keepTermsOnItems(tx, c.id);
    await tx.consignor.update({
      where: { id: c.id },
      data: { termsAskedAt: null, ...(c.agreementAcceptedAt ? {} : { currentTermsId: null }) },
    });
  }
  return consignors.filter((c) => !c.archivedAt).map((c) => c.id);
}

// ── Reading ────────────────────────────────────────────────────────────────────────────────

export interface ConsignorTermsView {
  /** What the organizer has set, in words. */
  offered: string;
  /** What new items come in under, in words. */
  current: string;
  /** True while the consignor has not accepted the offered terms. */
  waiting: boolean;
  askedAt: Date | null;
  /** The last acceptance on record. `terms` and `text` are null when it was made before they were kept. */
  accepted: { at: Date; terms: string | null; text: string | null } | null;
}

/** Terms per consignor id, for the organizer's list and detail page. */
export async function loadTermsViews(db: Db, consignors: any[], opts: { withText?: boolean } = {}): Promise<Map<string, ConsignorTermsView>> {
  const ids = consignors.map((c) => c.currentTermsId).filter(Boolean);
  const rows: any[] = ids.length
    ? await db.consignorTerms.findMany({
        where: { id: { in: ids } },
        select: {
          id: true, consignorId: true, commissionRate: true, useTieredCommission: true, tiers: true, acceptedAt: true,
          ...(opts.withText ? { agreementText: true } : {}),
        },
      })
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ladders = new Map<string, TermsTier[]>();
  const out = new Map<string, ConsignorTermsView>();
  for (const c of consignors) {
    if (c.useTieredCommission && !ladders.has(c.workspaceId)) ladders.set(c.workspaceId, await loadLadder(db, c.workspaceId));
    const offered: TermsFigures = { commissionRate: new Decimal(c.commissionRate), tiers: c.useTieredCommission ? ladders.get(c.workspaceId) ?? [] : [] };
    const row = c.currentTermsId ? byId.get(c.currentTermsId) : undefined;
    const current = row && row.consignorId === c.id ? figuresOfTermsRow(row) : offered;
    out.set(c.id, {
      offered: describeTerms(offered),
      current: describeTerms(current),
      waiting: !c.agreementAcceptedAt || termsKey(offered) !== termsKey(current),
      askedAt: c.termsAskedAt ?? null,
      accepted: c.agreementAcceptedAt
        ? { at: c.agreementAcceptedAt, terms: row?.acceptedAt ? describeTerms(current) : null, text: row?.acceptedAt ? row.agreementText ?? null : null }
        : null,
    });
  }
  return out;
}

const TAG_REF_LENGTH = 8;
export const tagTermsRef = (termsId: string) => termsId.slice(-TAG_REF_LENGTH);

/**
 * The terms a price tag's sale comes in under. A tag is printed when the goods arrive and becomes an item only when it
 * is sold, so its reference carries the end of the terms id of the day it was printed (tagTermsRef). A tag printed
 * before that existed goes by the oldest terms on record, which are the ones from before the first change.
 */
export async function termsIdForTag(tx: Db, consignorId: string, nonce: string): Promise<string> {
  const rows: Array<{ id: string }> = await tx.consignorTerms.findMany({
    where: { consignorId },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  const dash = nonce.lastIndexOf('-');
  const ref = dash === -1 ? '' : nonce.slice(dash + 1);
  const match = ref.length === TAG_REF_LENGTH ? rows.find((r) => tagTermsRef(r.id) === ref) : undefined;
  return match?.id ?? rows[0]?.id ?? ensureCurrentTermsId(tx, consignorId);
}
