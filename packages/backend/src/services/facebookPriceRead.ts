// The prices read off the organizer's own Facebook selling page, matched to the items waiting for a price change there.
// Facebook has no API for this, so the page is the only proof that a price was changed by hand. Pure (no database).

export interface FacebookPriceEntry { itemId?: string; title?: string; price: number }
export interface PriceItem { id: string; title: string }

export const FACEBOOK_PRICE_MAX_ENTRIES = 1000;

const norm = (s: string): string => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

// FindA.Sale titles stop at 80 characters while the listing may show a longer one (same rule as titleIs in fas-selectors.js).
const titleIs = (shown: string, title: string): boolean => {
  const have = norm(shown);
  const want = norm(title);
  return !!want && (have === want || (want.length >= 75 && have.startsWith(want)));
};

export function sanitizeFacebookPrices(raw: unknown): FacebookPriceEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: FacebookPriceEntry[] = [];
  for (const e of raw.slice(0, FACEBOOK_PRICE_MAX_ENTRIES)) {
    const price = e?.price;
    if (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > 10_000_000) continue;
    const itemId = typeof e.itemId === 'string' && e.itemId ? e.itemId.slice(0, 64) : undefined;
    const title = typeof e.title === 'string' && e.title.trim() ? e.title.slice(0, 300) : undefined;
    if (itemId || title) out.push({ ...(itemId ? { itemId } : {}), ...(title ? { title } : {}), price: Math.round(price) });
  }
  return out;
}

/**
 * Whole-dollar price Facebook shows, per item id. A title counts only when exactly one listing and exactly one item carry it:
 * with twins there is no telling which listing belongs to which item, so nothing is recorded.
 */
export function matchFacebookPrices(items: readonly PriceItem[], entries: readonly FacebookPriceEntry[]): Map<string, number> {
  const out = new Map<string, number>();
  const cards = entries.filter((e) => !e.itemId && e.title);
  for (const item of items) {
    const byId = entries.find((e) => e.itemId === item.id);
    if (byId) { out.set(item.id, byId.price); continue; }
    const own = cards.filter((c) => titleIs(c.title as string, item.title));
    if (own.length !== 1) continue;
    if (items.some((other) => other.id !== item.id && titleIs(own[0].title as string, other.title))) continue;
    out.set(item.id, own[0].price);
  }
  return out;
}
