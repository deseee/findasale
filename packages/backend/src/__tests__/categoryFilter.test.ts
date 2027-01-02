/**
 * The shopper category rule (utils/categoryFilter.ts): the SQL patterns and the Prisma filter, against a table of stored
 * categories. packages/frontend/lib/__tests__/categoryMatch.test.ts holds the page's counts to the same patterns.
 */
import { categoryPatterns, categoryWhere, distinctNames, escapeLike, nameCovers, shorterNames } from '../utils/categoryFilter';

const STORED = [
  'Home', 'HOME', 'Home & Garden', 'Home & Garden:Lamps', 'Home:Lamps', 'Homewares', 'Homemade & Craft', 'Clothing',
  'Clothing, Shoes & Accessories', 'Art', 'Art & Decor', 'Art:Prints', 'Articles', 'Artwork, Other', 'Books_Old', 'BooksXOld', '100% Wool', '100 Wool', 'a\\b', 'Tins', 'Tins ',
];

/** ILIKE as Postgres reads it: % is any text, _ is one character, \ makes the next one plain. */
const ilike = (value: string, pattern: string) => {
  const source = pattern.replace(/\\?[^]/g, (part) => {
    if (part === '%') return '[^]*';
    if (part === '_') return '[^]';
    return part.slice(-1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${source}$`, 'i').test(value);
};
const bySql = (name: string) => STORED.filter((stored) => categoryPatterns(name).some((pattern) => ilike(stored, pattern)));
/** Prisma sends equals and startsWith, both case-insensitive, as ILIKE and escapes nothing in them. */
const byPrisma = (name: string) =>
  STORED.filter((stored) =>
    (categoryWhere(name).OR as any[]).some(({ category }) => {
      expect(category.mode).toBe('insensitive');
      return ilike(stored, category.equals ?? `${category.startsWith}%`);
    }),
  );

describe('shopper category filter', () => {
  it.each([
    ['home', ['Home', 'HOME', 'Home & Garden', 'Home & Garden:Lamps', 'Home:Lamps']],
    ['Tins ', ['Tins ']], // a card for a name stored like this opens it
    ['tins', ['Tins']],
    ['Home & Garden', ['Home & Garden', 'Home & Garden:Lamps']],
    ['clothing', ['Clothing', 'Clothing, Shoes & Accessories']],
    ['Art', ['Art', 'Art & Decor', 'Art:Prints']],
    ['articles', ['Articles']],
    ['Books_Old', ['Books_Old']],
    ['100%', []],
    ['100% wool', ['100% Wool']],
    ['a\\b', ['a\\b']],
    ['%', []],
    ['furniture', []],
  ])('%s', (name, stored) => {
    expect(bySql(name)).toEqual(stored);
    expect(byPrisma(name)).toEqual(stored);
    expect(STORED.filter((category) => nameCovers(name, category))).toEqual(stored);
  });

  it('shorterNames gives every shorter name that covers a stored one', () => {
    expect(shorterNames('Home & Garden:Lamps')).toEqual(['Home', 'Home & Garden']);
    expect(shorterNames('Clothing, Shoes & Accessories')).toEqual(['Clothing', 'Clothing, Shoes']);
    for (const plain of ['Furniture', 'Homewares', ':Lamps', ' & More', '']) expect(shorterNames(plain)).toEqual([]);
    for (const stored of STORED) for (const name of shorterNames(stored)) expect(bySql(name)).toContain(stored);
  });

  it('distinctNames keeps each name once whatever its case, no blank ones, the first hundred', () => {
    expect(distinctNames(['Tins', '', 'tins', ' ', 'Tins ', 'Art', 'TINS'])).toEqual(['Tins', 'Tins ', 'Art']);
    const many = Array.from({ length: 150 }, (_, i) => `Path ${i}`);
    expect(distinctNames(many)).toEqual(many.slice(0, 100));
  });

  it('escapeLike leaves ordinary text alone', () => {
    expect(escapeLike("men's shoes & hats")).toBe("men's shoes & hats");
    expect(escapeLike('50%_\\')).toBe('50\\%\\_\\\\');
  });
});
