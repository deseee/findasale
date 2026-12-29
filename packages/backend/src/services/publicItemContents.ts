/**
 * publicItemContents.ts -- what a shopper is told about the pieces in an item: the "pieces in this lot" number
 * (Item.quantity) and a kit's contents (ItemKitComponent rows). Used by GET /items/:id.
 *
 * Shopper-safe by construction: a kit line carries only a title and a per-kit quantity. No component ids, prices,
 * cost, stock, status or notes. A component the viewer may not see (deleted, hidden, draft, held back by early access,
 * or in a sale that is not public) is not named; its pieces are only counted, so the total stays true.
 *
 * Item.quantity is only claimed as pieces when it can be trusted from the row alone (see isLotCountTrusted). Older rows
 * may hold a stock count typed before the field was labelled "Pieces in this lot", and photo batch analysis used to
 * write the number of PHOTOS grouped into the item (those rows are isSet).
 */
import { prisma } from '../lib/prisma';
import { isItemEmbargoedForViewer } from '../lib/saleLocationPrivacy';
import { KIT_LISTING_TYPE } from './itemKitStock';

export interface PublicKitContents {
  lines: Array<{ title: string; quantity: number }>;
  /** Pieces that belong to the kit but whose item this viewer may not see by name. */
  otherPieceCount: number;
  totalPieces: number;
}

export interface PublicItemContents {
  lotPieceCount: number | null;
  kitContents: PublicKitContents | null;
}

/** The edit form has called the field "Pieces in this lot" since 2026-10-03 (66e5dd164); a day of deploy margin added. */
export const LOT_LABEL_SINCE = new Date('2026-10-05T00:00:00Z');

export interface LotCountInput {
  createdAt?: Date | string | null;
  quantity?: number | null;
  listingType?: string | null;
  isSet?: boolean | null;
  userEditedFields?: string[] | null;
  bulkLot?: { id: string } | null;
}

/**
 * True when the organizer set or confirmed the number (userEditedFields), or the item is newer than the label and was
 * not grouped by photo batch analysis.
 */
export function isLotCountTrusted(item: LotCountInput): boolean {
  if ((item.userEditedFields ?? []).includes('quantity')) return true;
  if (item.isSet || !item.createdAt) return false;
  return new Date(item.createdAt).getTime() >= LOT_LABEL_SINCE.getTime();
}

/** The stored number when it would describe a lot at all, trusted or not. */
function lotCandidateOf(item: LotCountInput): number | null {
  const n = item.quantity;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 2) return null;
  if (item.listingType === KIT_LISTING_TYPE) return null; // a kit shows its contents instead
  if (item.bulkLot) return null; // a bulk lot's count is its stock, shown by the bulk lot card
  return n;
}

/** Pieces sold together as one lot, or null when there is nothing truthful to say. Never stock. */
export function lotPieceCountOf(item: LotCountInput): number | null {
  return isLotCountTrusted(item) ? lotCandidateOf(item) : null;
}

/** True when the item has a lot number that shoppers are not shown until the organizer confirms it. */
export function lotCountNeedsConfirm(item: LotCountInput): boolean {
  return lotCandidateOf(item) !== null && !isLotCountTrusted(item);
}

export interface KitComponentRow {
  quantity: number;
  componentItem: {
    title: string | null;
    deletedAt: Date | null;
    isActive: boolean;
    status: string;
    draftStatus: string | null;
    listingType: string | null;
    createdAt: Date;
    rarity: string | null;
    earlyAccessUntil: Date | null;
    isLegendary: boolean | null;
    legendaryVisibleAt: Date | null;
    sale: { status: string; deletedAt: Date | null } | null;
  };
}

/** Same public rules as the item page itself, applied to one component. */
export function mayNameComponent(c: KitComponentRow['componentItem'], viewer: unknown, now: Date = new Date()): boolean {
  if (c.deletedAt || !c.isActive || c.status === 'GRACE_LOCKED' || c.listingType === 'CONSIGNOR_TAG') return false;
  if (c.sale) {
    if (c.sale.deletedAt || (c.sale.status !== 'PUBLISHED' && c.sale.status !== 'ENDED')) return false;
    if (c.draftStatus === 'DRAFT') return false;
  } else if (c.draftStatus !== 'PUBLISHED') {
    return false;
  }
  return !isItemEmbargoedForViewer(c, viewer, now);
}

/** privileged = the kit's owner, their staff, or an admin: every component is named. */
export function shapeKitContents(rows: KitComponentRow[], viewer: unknown, privileged: boolean, now: Date = new Date()): PublicKitContents | null {
  if (rows.length === 0) return null;
  const lines: PublicKitContents['lines'] = [];
  let otherPieceCount = 0;
  let totalPieces = 0;
  for (const row of rows) {
    const quantity = Math.max(1, Math.floor(row.quantity) || 1);
    totalPieces += quantity;
    const title = String(row.componentItem.title ?? '').trim();
    if (title && (privileged || mayNameComponent(row.componentItem, viewer, now))) lines.push({ title, quantity });
    else otherPieceCount += quantity;
  }
  return { lines, otherPieceCount, totalPieces };
}

/**
 * Loads the two shopper fields for one item the caller has ALREADY decided the viewer may see. Ordinary single-piece
 * items cost no extra query. `checkStaff` is only asked when a signed-in, unprivileged viewer would miss a name.
 */
export async function loadPublicItemContents(
  item: { id: string; listingType?: string | null; quantity?: number | null },
  viewer: unknown,
  privileged: boolean,
  checkStaff: () => Promise<boolean>,
): Promise<PublicItemContents> {
  const none: PublicItemContents = { lotPieceCount: null, kitContents: null };

  if (item.listingType === KIT_LISTING_TYPE) {
    const rows = (await prisma.itemKitComponent.findMany({
      where: { kitItemId: item.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        quantity: true,
        componentItem: {
          select: {
            title: true,
            deletedAt: true,
            isActive: true,
            status: true,
            draftStatus: true,
            listingType: true,
            createdAt: true,
            rarity: true,
            earlyAccessUntil: true,
            isLegendary: true,
            legendaryVisibleAt: true,
            sale: { select: { status: true, deletedAt: true } },
          },
        },
      },
    })) as unknown as KitComponentRow[];
    const now = new Date();
    let kitContents = shapeKitContents(rows, viewer, privileged, now);
    if (kitContents && kitContents.otherPieceCount > 0 && !privileged && viewer && (await checkStaff())) {
      kitContents = shapeKitContents(rows, viewer, true, now);
    }
    return { ...none, kitContents };
  }

  if (typeof item.quantity !== 'number' || item.quantity < 2) return none;
  const extra = await prisma.item.findUnique({
    where: { id: item.id },
    select: { createdAt: true, isSet: true, userEditedFields: true, bulkLot: { select: { id: true } } },
  });
  return { ...none, lotPieceCount: lotPieceCountOf({ ...item, ...(extra ?? {}) }) };
}
