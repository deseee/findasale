/** The rarity filter on the search page. The values are the ones GET /api/search and /api/items/search take. */
export const RARITY_FILTER_OPTIONS = [
  { value: 'RARE_OR_LEGENDARY', label: 'Rare and Legendary' },
  { value: 'LEGENDARY', label: 'Legendary' },
  { value: 'RARE', label: 'Rare' },
] as const;

export type RarityFilterValue = '' | (typeof RARITY_FILTER_OPTIONS)[number]['value'];

/** The rarity on an item's badge: Legendary when its organizer marked it so, whatever the price made it. */
export function shownRarity(item: { rarity?: string | null; isLegendary?: boolean | null }): string | null {
  return item.isLegendary ? 'LEGENDARY' : item.rarity ?? null;
}

/** Reads the filter from the page address. Anything else means no filter. */
export function parseRarityFilterValue(value: unknown): RarityFilterValue {
  const wanted = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return RARITY_FILTER_OPTIONS.find((option) => option.value === wanted)?.value ?? '';
}
