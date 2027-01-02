/**
 * Shopper category filter. A shopper picks a short name ("home"), while Item.category often holds a longer eBay name
 * ("Home & Garden") or a path ("Home:Lamps"). A name matches a stored category that is the same, or that starts with
 * the name followed by one of ENDINGS, whatever the case. So "Art" finds "Art & Decor" and never "Articles".
 * The Items tab counts with the same rule: packages/frontend/lib/categoryMatch.ts, held to this one by its test.
 *
 * PURE: no prisma client, no services.
 */
import type { Prisma } from '@prisma/client';

const ENDINGS = [':', ' &', ','];

/** For ILIKE, where %, _ and \ are pattern characters: makes them mean themselves. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, '\\$&');

/** The ILIKE patterns for a category name. A stored category that fits any of them matches. */
export function categoryPatterns(name: string): string[] {
  const exact = escapeLike(name);
  return [exact, ...ENDINGS.map((ending) => `${exact}${ending}%`)];
}

/** The same rule for a stored category at hand. */
export const nameCovers = (name: string, stored: string): boolean => {
  const [short, long] = [name.toLowerCase(), stored.toLowerCase()];
  return long === short || ENDINGS.some((ending) => long.startsWith(short + ending));
};

/** Every shorter name that covers a stored category: "Home & Garden:Lamps" is also in "Home" and in "Home & Garden". */
export const shorterNames = (stored: string): string[] =>
  Array.from(stored, (_char, i) => stored.slice(0, i)).filter(
    (name) => name.trim() !== '' && ENDINGS.some((ending) => stored.startsWith(ending, name.length)),
  );

// A card on /categories stands for a few dozen stored names at the very most
const MAX_NAMES = 100;

/** The names a category page is asked for: each once whatever its case, no blank ones, and not without end. */
export function distinctNames(names: string[]): string[] {
  const seen = new Set<string>();
  const distinct = names.filter((name) => {
    const key = name.toLowerCase();
    return name.trim() !== '' && !seen.has(key) && seen.add(key);
  });
  return distinct.slice(0, MAX_NAMES);
}

/** The same rule as a Prisma filter. Prisma sends both of these as ILIKE patterns and escapes neither. */
export function categoryWhere(name: string): Prisma.ItemWhereInput {
  const exact = escapeLike(name);
  return {
    OR: [
      { category: { equals: exact, mode: 'insensitive' } },
      ...ENDINGS.map((ending) => ({ category: { startsWith: `${exact}${ending}`, mode: 'insensitive' as const } })),
    ],
  };
}
