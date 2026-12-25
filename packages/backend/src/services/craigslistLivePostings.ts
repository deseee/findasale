/**
 * A Craigslist scan reports the postings it sees ACTIVE on the organizer's account. When FindA.Sale's newest record for
 * the matching item says the posting was removed, that record is wrong: a new POST/POSTED row puts the posting back on
 * record, so a sold item is served for removal again and an unsold one is not posted a second time.
 */

export const SEEN_LIVE_MARKER = 'seen_live_on_craigslist';
/** One posting is put back at most this many times, so a bad report can never loop removals. */
export const MAX_REVIVALS_PER_POSTING = 2;
const CRAIGSLIST_TITLE_CUTS = [70, 80];

import { postingTitleOf } from './marketplaceListingRef';

export interface SeenPosting { postingId: string; title: string; href?: string }

export interface PostingItemRow {
  action: string;
  status: string;
  remoteListingId: string | null;
  lastErrorMessage: string | null;
  createdAt: Date;
}

export interface PostingItem {
  id: string;
  title: string;
  status: string;
  stockTotal: number | null;
  stockSold: number | null;
  /** CRAIGSLIST job rows only. */
  rows: PostingItemRow[];
}

export interface RevivalPlan {
  revive: Array<{ itemId: string; postingId: string; href: string; storedRef?: string }>;
  /** Sold items with units left: reported, never queued for removal automatically. */
  stockLeft: string[];
  /** Active postings no item can be named for (often an older copy under an earlier title). */
  unmatched: string[];
}

export function postingIdOf(ref: string | null | undefined): string {
  const s = String(ref ?? '').trim().replace(/#title=[^#]*$/, '');
  if (/^\d{9,12}$/.test(s)) return s;
  const m = /\/(\d{9,12})\.html(?:[?#]|$)/.exec(s);
  return m ? m[1] : '';
}

export function foldPostingTitle(value: string): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s*-\s*\$\s?\d[\d,]*(?:\.\d{1,2})?\s*$/, '')
    .replace(/\s*(?:\.{3,}|\u2026)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function titleMatches(postingTitle: string, itemTitle: string): boolean {
  if (!postingTitle || !itemTitle) return false;
  if (postingTitle === itemTitle) return true;
  return CRAIGSLIST_TITLE_CUTS.some((n) => itemTitle.length > n && postingTitle === itemTitle.slice(0, n).trim());
}

export function planRevivals(postings: readonly SeenPosting[], items: readonly PostingItem[]): RevivalPlan {
  const byPostingId = new Map<string, Set<PostingItem>>();
  for (const item of items) {
    for (const row of item.rows) {
      const id = row.action === 'POST' ? postingIdOf(row.remoteListingId) : '';
      if (!id) continue;
      if (!byPostingId.has(id)) byPostingId.set(id, new Set());
      byPostingId.get(id)!.add(item);
    }
  }
  // An item answers to its own title and to any title saved with one of its postings.
  const titles = items.map((item) => ({
    item,
    all: [item.title, ...item.rows.map((r) => postingTitleOf(r.remoteListingId))].filter(Boolean).map(foldPostingTitle),
  }));
  const plan: RevivalPlan = { revive: [], stockLeft: [], unmatched: [] };
  const taken = new Set<string>();

  for (const posting of postings) {
    const id = postingIdOf(posting.postingId);
    if (!id) continue;
    // The title must agree; a saved id only decides between items that share it.
    const wanted = foldPostingTitle(posting.title);
    let owners = titles.filter((t) => t.all.some((x) => titleMatches(wanted, x))).map((t) => t.item);
    const recorded = byPostingId.get(id);
    if (owners.length > 1 && recorded) owners = owners.filter((o) => recorded.has(o));
    if (!owners.length) plan.unmatched.push(id);
    // Two possible owners: acting could take down the wrong listing.
    if (owners.length !== 1) continue;
    const item = owners[0];
    if (taken.has(item.id)) continue;
    // Only items FindA.Sale itself posted to Craigslist.
    if (!item.rows.some((r) => r.action === 'POST' && r.status === 'POSTED')) continue;
    const latest = item.rows
      .filter((r) => !(r.action === 'REMOVE' && r.status === 'SKIPPED'))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (!latest || !(latest.action === 'REMOVE' && latest.status === 'REMOVED')) continue;
    if (item.status === 'SOLD' && (item.stockTotal ?? 1) > 1 && (item.stockSold ?? 0) < (item.stockTotal ?? 1)) {
      plan.stockLeft.push(item.id);
      continue;
    }
    const revivals = item.rows.filter((r) => r.lastErrorMessage === SEEN_LIVE_MARKER && postingIdOf(r.remoteListingId) === id).length;
    if (revivals >= MAX_REVIVALS_PER_POSTING) continue;
    taken.add(item.id);
    // Keep the saved posting title on the restored record.
    const titled = item.rows.map((r) => r.remoteListingId).find((ref) => postingIdOf(ref) === id && postingTitleOf(ref));
    plan.revive.push({ itemId: item.id, postingId: id, href: String(posting.href ?? ''), ...(titled ? { storedRef: titled } : {}) });
  }
  return plan;
}
