/**
 * purchasableItem.ts (2026-12-27)
 *
 * One rule for online checkout: a shopper can pay for an item only while they could open it. It is the same visibility
 * rule the item page (GET /items/:id) and bidding (POST /items/:id/bids) apply: the sale is not deleted, the item is
 * active, not a draft, not grace-locked, not a register-only price tag, and not inside an early-access window for this
 * viewer.
 *
 * Only for the shopper-facing online checkout. Holds, hold invoices, payment requests, the register and booth carts sell
 * items a shopper cannot browse on purpose, have their own checks, and must not use this.
 */

import { isItemEmbargoedForViewer } from '../lib/saleLocationPrivacy';

export interface PurchasableItemInput {
  isActive?: boolean | null;
  status?: string | null;
  draftStatus?: string | null;
  listingType?: string | null;
  createdAt?: Date | string | null;
  rarity?: string | null;
  earlyAccessUntil?: Date | string | null;
  isLegendary?: boolean | null;
  legendaryVisibleAt?: Date | string | null;
  sale?: { deletedAt?: Date | string | null } | null;
}

/** Item columns the rule reads, for callers that use a `select`. The nested sale also needs `deletedAt`. */
export const PURCHASABLE_ITEM_SELECT = {
  isActive: true,
  draftStatus: true,
  createdAt: true,
  rarity: true,
  earlyAccessUntil: true,
  isLegendary: true,
  legendaryVisibleAt: true,
} as const;

export function canViewerBuyItemOnline(item: PurchasableItemInput, viewer: unknown, now: Date = new Date()): boolean {
  if (!item.sale || item.sale.deletedAt) return false;
  if (item.isActive !== true) return false;
  if (item.status === 'GRACE_LOCKED' || item.draftStatus === 'DRAFT' || item.listingType === 'CONSIGNOR_TAG') return false;
  return !isItemEmbargoedForViewer(item, viewer, now);
}
