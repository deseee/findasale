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

/** How many items one or more category names cover, each item once. */
export const countInCategory = (rows: { name: string; count: number }[], ...names: string[]): number =>
  rows.reduce((sum, row) => (names.some((name) => categoryMatches(name, row.name)) ? sum + row.count : sum), 0);

/** The category page that lists the items of all these names. */
export function categoryHref(first: string, ...others: string[]): string {
  const also = others.filter((name, i) => ![first, ...others.slice(0, i)].some((earlier) => categoryMatches(earlier, name)));
  return `/categories/${encodeURIComponent(first)}${also.length > 0 ? `?also=${encodeURIComponent(also.join('|'))}` : ''}`;
}
