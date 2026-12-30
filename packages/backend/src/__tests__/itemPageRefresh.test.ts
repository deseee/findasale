/**
 * Which saved public pages are made again when an item changes (services/itemPageRefreshService.ts): the item page and
 * the sale page when the item goes away from the public or comes back, nothing for a change shoppers cannot see.
 */
const mockTrigger = jest.fn();
const mockDebounced = jest.fn();
jest.mock('../services/revalidationService', () => ({
  triggerRevalidation: (...a: unknown[]) => mockTrigger(...a),
  debouncedTriggerSaleAndCityRevalidation: (...a: unknown[]) => mockDebounced(...a),
}));

import { pagesToRefresh, refreshItemPages, salesWithNewHeldItem, type PageItem } from '../services/itemPageRefreshService';

const HOUR = 3600000;
const NOW = new Date('2026-12-29T12:00:00Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const item = (over: Partial<PageItem> = {}): PageItem => ({
  id: 'i1', saleId: 's1', isActive: true, status: 'AVAILABLE', draftStatus: 'PUBLISHED', listingType: 'FIXED', rarity: 'COMMON',
  createdAt: at(-100), earlyAccessUntil: null, isLegendary: false, legendaryVisibleAt: at(-90), ...over,
});
const HELD = { isLegendary: true, legendaryVisibleAt: at(12) };
const BOTH = ['/items/i1', '/sales/s1'];

beforeEach(() => {
  mockTrigger.mockReset().mockResolvedValue(undefined);
  mockDebounced.mockReset();
});

describe('pagesToRefresh', () => {
  it.each([
    ['put on hold', {}, HELD, BOTH],
    ['made Rare while new', { createdAt: at(-1) }, { createdAt: at(-1), rarity: 'RARE' }, BOTH],
    ['taken off hold', HELD, {}, BOTH],
    ['hidden', {}, { isActive: false }, BOTH],
    ['unpublished', {}, { draftStatus: 'DRAFT' }, BOTH],
    ['shown again', { isActive: false }, {}, BOTH],
    ['moved to another sale', {}, { saleId: 's2' }, ['/items/i1', '/sales/s1', '/sales/s2']],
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
    expect(pagesToRefresh(many, [], NOW)).toEqual(['/items/a', '/sales/s1', '/items/b', '/items/c']);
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
    expect(mockTrigger.mock.calls.map((c: any[]) => c[0].length)).toEqual([20, 20, 6]);
    expect(new Set(mockTrigger.mock.calls.flatMap((c: any[]) => c[0])).size).toBe(46);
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
