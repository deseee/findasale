/**
 * Which saved public pages are made again when an item changes (services/itemPageRefreshService.ts): the item page and
 * the sale page when the item goes away from the public or comes back, nothing for a change shoppers cannot see. The
 * city, category, tag and inspiration pages that list it follow once, for all changes of a short while together.
 */
const mockTrigger = jest.fn();
const mockDebounced = jest.fn();
const mockLater = jest.fn();
const mockSales = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: { sale: { findMany: (...a: unknown[]) => mockSales(...a) } } }));
jest.mock('../services/revalidationService', () => ({
  MAX_TAKEDOWN_ITEM_PATHS: 100,
  citySlugFromCityState: (city: string, state: string) => (city ? `${city}-${state}`.toLowerCase() : null),
  triggerRevalidation: (...a: unknown[]) => mockTrigger(...a),
  revalidateLater: (...a: unknown[]) => mockLater(...a),
  debouncedTriggerSaleAndCityRevalidation: (...a: unknown[]) => mockDebounced(...a),
}));

import { MAX_LIST_PATHS, pagesToRefresh, refreshItemPages, refreshListPages, salesWithNewHeldItem, type PageItem } from '../services/itemPageRefreshService';

const HOUR = 3600000;
const NOW = new Date('2026-12-29T12:00:00Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const item = (over: Partial<PageItem> = {}): PageItem => ({
  id: 'i1', saleId: 's1', isActive: true, status: 'AVAILABLE', draftStatus: 'PUBLISHED', listingType: 'FIXED', rarity: 'COMMON',
  createdAt: at(-100), earlyAccessUntil: null, isLegendary: false, legendaryVisibleAt: at(-90), ...over,
});
const HELD = { isLegendary: true, legendaryVisibleAt: at(12) };
const BOTH = ['/sales/s1', '/items/i1'];

beforeEach(async () => {
  mockTrigger.mockReset().mockResolvedValue(undefined);
  mockSales.mockReset().mockResolvedValue([]);
  await refreshListPages(); // empty what the test before this one left waiting
  mockTrigger.mockClear();
  mockSales.mockClear();
  mockDebounced.mockReset();
  mockLater.mockReset();
});

describe('pagesToRefresh', () => {
  it.each([
    ['put on hold', {}, HELD, BOTH],
    ['made Rare while new', { createdAt: at(-1) }, { createdAt: at(-1), rarity: 'RARE' }, BOTH],
    ['taken off hold', HELD, {}, BOTH],
    ['hidden', {}, { isActive: false }, BOTH],
    ['unpublished', {}, { draftStatus: 'DRAFT' }, BOTH],
    ['shown again', { isActive: false }, {}, BOTH],
    ['moved to another sale', {}, { saleId: 's2' }, ['/sales/s1', '/sales/s2', '/items/i1']],
    ['put into inventory', {}, { saleId: null }, BOTH],
    ['a new title or price', {}, {}, []],
    ['made Legendary, already open to everyone', {}, { isLegendary: true }, []],
    ['a held item edited', HELD, HELD, []],
    ['a hidden item put on hold', { isActive: false }, { isActive: false, ...HELD }, []],
    ['published for the first time', { draftStatus: 'DRAFT', legendaryVisibleAt: null }, {}, []],
  ])('%s', (_label, before, after, paths) => {
    expect(pagesToRefresh([item(before)], [item(after)], NOW)).toEqual(paths);
  });

  it('a deleted item was public or it was not', () => {
    expect(pagesToRefresh([item()], [], NOW)).toEqual(BOTH);
    expect(pagesToRefresh([item(HELD)], [], NOW)).toEqual([]);
    expect(pagesToRefresh([], [item()], NOW)).toEqual([]); // a new item has no old page
  });

  it('names a sale once for many of its items', () => {
    const many = ['a', 'b', 'c'].map((id) => item({ id }));
    expect(pagesToRefresh(many, [], NOW)).toEqual(['/sales/s1', '/items/a', '/items/b', '/items/c']);
  });
});

describe('salesWithNewHeldItem', () => {
  it('names the sale of a Rare or Legendary item that was just published', () => {
    expect(salesWithNewHeldItem([], [item(HELD)])).toEqual(['s1']);
    expect(salesWithNewHeldItem([item({ draftStatus: 'DRAFT' })], [item({ rarity: 'RARE' })])).toEqual(['s1']);
  });

  it('does not for a plain item, an edit, a draft or an item without a sale', () => {
    expect(salesWithNewHeldItem([], [item()])).toEqual([]);
    expect(salesWithNewHeldItem([item()], [item(HELD)])).toEqual([]); // pagesToRefresh has that one
    expect(salesWithNewHeldItem([], [item({ ...HELD, draftStatus: 'DRAFT' })])).toEqual([]);
    expect(salesWithNewHeldItem([], [item({ ...HELD, saleId: null })])).toEqual([]);
  });
});

describe('refreshItemPages', () => {
  it('sends the pages in groups the page server can finish in time', async () => {
    const many = [...Array(45).keys()].map((i) => item({ id: `i${i}` }));
    await refreshItemPages(many, []);
    expect(mockTrigger.mock.calls.map((c: any[]) => c[0].length)).toEqual([...Array(9).fill(5), 1]);
    expect(new Set(mockTrigger.mock.calls.flatMap((c: any[]) => c[0])).size).toBe(46);
  });

  it('sale pages first, then what the public may no longer see, and the pages past the limit follow later', async () => {
    const quiet = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const back = [...Array(60).keys()].map((i) => item({ id: `back${i}`, isActive: false }));
    const gone = [...Array(70).keys()].map((i) => item({ id: `gone${i}`, saleId: 's2' }));
    await refreshItemPages([...back, ...gone], [...back.map((lot) => ({ ...lot, isActive: true })), ...gone.map((lot) => ({ ...lot, isActive: false }))]);
    const sent = mockTrigger.mock.calls.flatMap((c: any[]) => c[0] as string[]);
    expect(sent.slice(0, 2).sort()).toEqual(['/sales/s1', '/sales/s2']);
    expect(sent).toHaveLength(102);
    expect(sent.slice(2, 72).every((path) => path.startsWith('/items/gone'))).toBe(true);
    expect(quiet.mock.calls[0][0]).toContain('30 of 130 item pages');
    quiet.mockRestore();
    expect(mockLater).toHaveBeenCalledTimes(1);
    const later: string[] = mockLater.mock.calls[0][0];
    expect(later).toHaveLength(30);
    expect(new Set([...sent, ...later]).size).toBe(132); // every page is in one of the two
  });

  it('asks once more for the pages that failed, and only for those', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockTrigger.mockResolvedValueOnce(['/items/i1']);
    await refreshItemPages([item()], []);
    expect(mockTrigger.mock.calls.map((c: any[]) => c[0])).toEqual([BOTH, ['/items/i1']]);
    mockTrigger.mockReset().mockResolvedValue(['/items/i1']); // it fails again: no third try
    await refreshItemPages([item()], []);
    expect(mockTrigger).toHaveBeenCalledTimes(2);
    expect(quiet).toHaveBeenCalled();
    quiet.mockRestore();
  });

  it('asks for the sale page of a new held item, and nothing for a change nobody sees', async () => {
    await refreshItemPages([], [item({ isLegendary: true, legendaryVisibleAt: null })]);
    expect(mockDebounced).toHaveBeenCalledWith('s1', null);
    expect(mockTrigger).not.toHaveBeenCalled();
    mockDebounced.mockClear();
    await refreshItemPages([item()], [item()]);
    expect(mockDebounced).not.toHaveBeenCalled();
    expect(mockTrigger).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockTrigger.mockRejectedValue(new Error('page server down'));
    await expect(refreshItemPages([item()], [])).resolves.toBeUndefined();
    quiet.mockRestore();
  });
});

describe('the pages that list many items', () => {
  const HIDDEN = { isActive: false };
  const paths = () => mockTrigger.mock.calls.flatMap((c: any[]) => c[0] as string[]);

  it('one refresh for a bulk change: every city, category and curated tag once', async () => {
    const lots = [...Array(300).keys()].map((i) => item({ id: `i${i}`, saleId: `s${i % 3}`, category: i % 2 ? 'Furniture' : 'Home & Garden', tags: ['oak', 'my own tag'] }));
    mockSales.mockResolvedValue([{ city: 'Paw-Paw', state: 'MI' }, { city: 'Paw-Paw', state: 'MI' }, { city: null, state: null }]);
    await refreshItemPages(lots, lots.map((lot) => ({ ...lot, ...HIDDEN })));
    await refreshItemPages([item({ id: 'later', category: 'Furniture' })], []);
    mockTrigger.mockClear();
    await refreshListPages();
    expect(mockSales).toHaveBeenCalledTimes(1);
    expect(mockSales.mock.calls[0][0].where).toEqual({ id: { in: ['s0', 's1', 's2'] } });
    expect(paths().sort()).toEqual([
      '/categories/Furniture', '/categories/Home', '/categories/Home%20%26%20Garden', '/categories/furniture', '/city/paw-paw-mi', '/inspiration', '/tags/oak',
    ]);
    mockTrigger.mockClear();
    await refreshListPages(); // nothing left
    expect(mockTrigger).not.toHaveBeenCalled();
  });

  it.each([
    ['Jewelry & Watches', ['jewelry', 'Jewelry', 'Jewelry & Watches']],
    ['Clothing, Shoes & Accessories', ['clothing', 'Clothing', 'Clothing, Shoes', 'Clothing, Shoes & Accessories']],
    ['Furniture:Chairs', ['furniture', 'Furniture', 'Furniture:Chairs']],
    ['Home & Garden', ['Home', 'Home & Garden']],
    ['Artwork', ['Artwork']],
    ['ART', ['art', 'ART']],
  ])('%s: every category page that lists it', async (category, names) => {
    await refreshItemPages([item({ category })], []);
    mockTrigger.mockClear();
    await refreshListPages();
    expect(paths()).toEqual(['/inspiration', ...names.map((name) => `/categories/${encodeURIComponent(name)}`)]);
  });

  it('the short category pages are never the ones left out by the limit', async () => {
    const lots = [...Array(200).keys()].map((i) => item({ id: `i${i}`, category: `Path ${i}` }));
    await refreshItemPages([...lots, item({ id: 'ring', category: 'Jewelry & Watches' })], []);
    mockTrigger.mockClear();
    await refreshListPages();
    expect(paths()).toHaveLength(MAX_LIST_PATHS);
    expect(paths()).toEqual(expect.arrayContaining(['/categories/jewelry', '/categories/Jewelry']));
  });

  it('waits for nothing when nobody can see the change', async () => {
    await refreshItemPages([item({ category: 'Furniture' })], [item({ category: 'Tools' })]);
    await refreshItemPages([], [item({ ...HELD, category: 'Furniture' })]); // a first publish is on no saved list
    await refreshListPages();
    expect(paths()).toEqual([]);
  });

  it('is bounded, sent in small groups, and does without the city when it cannot be looked up', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const lots = [...Array(200).keys()].map((i) => item({ id: `i${i}`, category: `Category ${i}` }));
    await refreshItemPages(lots, []);
    mockTrigger.mockClear();
    mockSales.mockRejectedValue(new Error('database down'));
    await refreshListPages();
    expect(paths()).toHaveLength(MAX_LIST_PATHS);
    expect(paths()[0]).toBe('/inspiration');
    expect(Math.max(...mockTrigger.mock.calls.map((c: any[]) => c[0].length))).toBeLessThanOrEqual(4);
    await refreshItemPages([item({ category: 'Furniture' })], []);
    mockTrigger.mockRejectedValue(new Error('page server down'));
    await expect(refreshListPages()).resolves.toBeUndefined();
    quiet.mockRestore();
  });
});
