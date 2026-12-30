/**
 * Which stored categories a shopper's category name covers. The same rule as the search itself, so a count beside a
 * name is what picking it finds: packages/backend/src/utils/categoryFilter.ts (the test holds the two together).
 * Pure module: no React state, no side effects.
 */
const ENDINGS = [':', ' &', ','];

/** "home" covers "Home", "Home & Garden" and "Home:Lamps". "art" never covers "Articles". */
export function categoryMatches(name: string, stored: string | null | undefined): boolean {
  const short = name.toLowerCase();
  const long = (stored ?? '').toLowerCase();
  return long === short || ENDINGS.some((ending) => long.startsWith(short + ending));
}

/**
 * What a pick on a sale's own page shows. A tag is a loose name ("home"). A row of the category dropdown is one stored
 * category, and the longer names have rows of their own.
 */
export const pickedCategoryMatches = (picked: string | null, stored: string | null | undefined, picks: 'tags' | 'dropdown'): boolean =>
  picked === null || (picks === 'tags' ? categoryMatches(picked, stored) : (stored ?? '').toLowerCase() === picked.toLowerCase());

/** How many items one or more category names cover, each item once. */
export const countInCategory = (rows: { name: string; count: number }[], ...names: string[]): number =>
  rows.reduce((sum, row) => (names.some((name) => categoryMatches(name, row.name)) ? sum + row.count : sum), 0);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The category page that lists the items of all these names. A name that another one covers isn't in the address. */
export function categoryHref(first: string, ...others: string[]): string {
  const names = [first, ...others];
  const also = others.filter(
    (name, i) => !names.some((other, j) => (same(other, name) ? j <= i : categoryMatches(other, name))),
  );
  return `/categories/${encodeURIComponent(first)}${also.length > 0 ? `?also=${encodeURIComponent(also.join('|'))}` : ''}`;
}

const COINS = /\b(coins?|currency|paper money|bullion|numismatics?)\b/i;

/**
 * The path a coin series is filed under, up to its first part about coins: "Coins & Paper Money" for
 * "Coins & Paper Money:Coins: US:Dollars:Morgan (1878-1921)". One such name covers every series, so the coins card
 * doesn't have to list them. A path without such a part isn't about coins and has none; a name without a path is
 * its own.
 */
export function coinsPath(category: string): string | null {
  const parts = category.split(':');
  const at = parts.findIndex((part) => COINS.test(part));
  if (at >= 0) return parts.slice(0, at + 1).join(':');
  return parts.length === 1 ? category : null;
}
