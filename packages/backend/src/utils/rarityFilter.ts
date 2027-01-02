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

/** The rarity a shopper is shown: Legendary when its organizer marked it so, whatever the price made it. */
export function shownRarity<T extends string | null | undefined>(item: { rarity?: T; isLegendary?: boolean | null }): T | 'LEGENDARY' {
  return item.isLegendary ? 'LEGENDARY' : (item.rarity as T);
}

/** Prisma form of the rarity filter, for the saved search alerts and the Rare Finds feed. RARITY_SQL in itemSearchService is the same rule. */
export function rarityWhere(filter: RarityFilter): Prisma.ItemWhereInput {
  const legendary: Prisma.ItemWhereInput[] = [{ isLegendary: true }, { rarity: 'LEGENDARY' }];
  if (filter === 'LEGENDARY') return { OR: legendary };
  if (filter === 'RARE') return { rarity: 'RARE', isLegendary: false };
  return { OR: [...legendary, { rarity: 'RARE' }] };
}
