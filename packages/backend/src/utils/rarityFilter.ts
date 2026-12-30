/** The shopper's rarity filter in search (GET /api/search and GET /api/items/search). */
import type { Prisma } from '@prisma/client';

/** Rarity choices a shopper can filter by. An item its organizer marked Legendary counts as Legendary. */
export const RARITY_FILTERS = ['RARE_OR_LEGENDARY', 'RARE', 'LEGENDARY'] as const;
export type RarityFilter = (typeof RARITY_FILTERS)[number];

/** Any other text is no filter, so an old or mistyped link still finds something. */
export function parseRarityFilter(value: unknown): RarityFilter | undefined {
  const wanted = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return RARITY_FILTERS.find((filter) => filter === wanted);
}

/** Prisma form of the rarity filter, for the item list of GET /api/search. */
export function rarityWhere(filter: RarityFilter): Prisma.ItemWhereInput {
  const legendary: Prisma.ItemWhereInput[] = [{ isLegendary: true }, { rarity: 'LEGENDARY' }];
  if (filter === 'LEGENDARY') return { OR: legendary };
  if (filter === 'RARE') return { rarity: 'RARE' };
  return { OR: [...legendary, { rarity: 'RARE' }] };
}
