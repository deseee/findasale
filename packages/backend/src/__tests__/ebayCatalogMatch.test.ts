/**
 * eBay catalog numbers: the search reaches eBay inside the proxy path with the seller's token, only a certain match counts,
 * and nothing is written over a typed value or onto an item that is already on eBay. No network, no database.
 */
const mockGet = jest.fn();
const mockRefresh = jest.fn();
const mockLimited = jest.fn();
const mockTrack = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: any[]) => mockGet(...a), post: jest.fn() } }));
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../lib/aiCostTracker', () => ({}));
jest.mock('../services/cloudAIService', () => ({ isAnthropicAvailable: () => false }));
jest.mock('../lib/ebayRateLimiter', () => ({ isEbayRateLimited: () => mockLimited(), trackEbayCall: () => mockTrack() }));
jest.mock('../controllers/ebayController', () => ({ getEbayAccessToken: async () => 'app', refreshEbayAccessToken: (...a: any[]) => mockRefresh(...a) }));

import { findCertainCatalogMatch, normalizeGtin, searchCatalogProduct } from '../services/ebayTaxonomyService';
import { enrichItemFromCatalog } from '../services/ebayCatalogLookup';
import { enrichItem, planEnrichmentApply, _clearEnrichmentCache } from '../services/productEnrichment';

const UPC = '036000291452';
const product = (over: any = {}) => ({ epid: '111', title: 'Acme AP-40 Pump', brand: 'Acme', gtin: [UPC], mpn: ['AP-40'], image: { imageUrl: 'https://img.example/1.jpg' }, ...over });
const answer = (...products: any[]) => mockGet.mockResolvedValue({ data: { productSummaries: products } });
const sentPath = () => mockGet.mock.calls[0][1].params.path;

beforeEach(() => {
  jest.clearAllMocks();
  _clearEnrichmentCache();
  mockLimited.mockReturnValue(false);
  mockRefresh.mockResolvedValue('seller-token');
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

it('puts the search inside the proxy path, sends the given token, and counts the call', async () => {
  answer(product());
  expect(await searchCatalogProduct('tok', { mpn: 'AP 40/B', brand: 'acme' })).toEqual([
    { epid: '111', title: 'Acme AP-40 Pump', brand: 'Acme', image: 'https://img.example/1.jpg' },
  ]);
  expect(mockGet.mock.calls[0][1].params).toEqual({ path: '/commerce/catalog/v1_beta/product_summary/search?mpn=AP%2040%2FB&limit=50' });
  expect(mockGet.mock.calls[0][1].headers.Authorization).toBe('Bearer tok');
  expect(mockTrack).toHaveBeenCalledTimes(1);
  expect(await searchCatalogProduct('tok', { brand: 'Acme' })).toEqual([]);
  expect(mockGet).toHaveBeenCalledTimes(1);
});

it('makes no call over the daily limit, and an eBay error is an empty answer', async () => {
  mockLimited.mockReturnValue(true);
  expect(await searchCatalogProduct('tok', { upc: UPC })).toEqual([]);
  expect(mockGet).not.toHaveBeenCalled();
  mockLimited.mockReturnValue(false);
  mockGet.mockRejectedValue({ response: { status: 403 } });
  expect(await searchCatalogProduct('tok', { upc: UPC })).toEqual([]);
  expect(await findCertainCatalogMatch('tok', { gtin: UPC })).toBeNull();
});

it('reads one product number the same however it is written, and refuses a wrong check digit', () => {
  expect(normalizeGtin(UPC)).toBe('00036000291452');
  expect(normalizeGtin('0036000291452')).toBe('00036000291452');
  expect(normalizeGtin('0-306-40615-2')).toBe(normalizeGtin('9780306406157'));
  expect(normalizeGtin('036000291453')).toBeNull();
  expect(normalizeGtin('0306406153')).toBeNull();
  expect(normalizeGtin('000000000000')).toBeNull();
  expect(normalizeGtin('12345')).toBeNull();
});

describe('a certain match', () => {
  it('one product with the same product number', async () => {
    answer(product(), product({ epid: '222', gtin: ['4006381333931'] }));
    expect(await findCertainCatalogMatch('tok', { gtin: UPC })).toEqual({ epid: '111', title: 'Acme AP-40 Pump', brand: 'Acme' });
    expect(sentPath()).toContain(`gtin=${UPC}&`);
  });

  it('an ISBN-10 is asked for as its ISBN-13', async () => {
    answer(product({ gtin: ['9780306406157'] }));
    expect(await findCertainCatalogMatch('tok', { gtin: '0306406152' })).toMatchObject({ epid: '111' });
    expect(sentPath()).toContain('gtin=9780306406157&');
  });

  it('one product with the same brand and part number', async () => {
    answer(product(), product({ epid: '222', brand: 'Other' }), product({ epid: '333', mpn: ['AP-400'] }));
    expect(await findCertainCatalogMatch('tok', { brand: ' ACME ', mpn: 'ap-40' })).toMatchObject({ epid: '111' });
  });

  it.each([
    ['nothing found', { gtin: UPC }, []],
    ['two products with that number', { gtin: UPC }, [product(), product({ epid: '222' })]],
    ['a product without that number', { gtin: UPC }, [product({ gtin: ['4006381333931'] })]],
    ['another brand than the item', { gtin: UPC, brand: 'Bolt' }, [product()]],
    ['two products with that brand and part number', { brand: 'Acme', mpn: 'AP-40' }, [product(), product({ epid: '222' })]],
    ['only the part number', { brand: 'Bolt', mpn: 'AP-40' }, [product()]],
    ['a full page', { brand: 'Acme', mpn: 'AP-40' }, [product(), ...Array.from({ length: 49 }, () => product({ brand: 'Other' }))]],
    ['no catalog number', { gtin: UPC }, [product({ epid: undefined })]],
  ])('is not: %s', async (_name, item, products) => {
    answer(...products);
    expect(await findCertainCatalogMatch('tok', item)).toBeNull();
  });

  it('is not looked for with a bad product number or only half of brand and part number', async () => {
    for (const item of [{ gtin: '036000291453' }, { brand: 'Acme' }, { mpn: 'AP-40' }, {}]) expect(await findCertainCatalogMatch('tok', item)).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('writing it to an item', () => {
  const merge = (item: any, ctx: any = { organizerId: 'org1' }) => enrichItem({ title: 'Acme AP-40 pump', ...item }, ctx).then((r) => r.merged);

  it('uses the seller\'s own eBay sign-in, and does nothing without one', async () => {
    answer(product());
    expect(await enrichItemFromCatalog({ gtin: UPC }, 'org1')).toEqual({ identifiers: { epid: '111', brand: 'Acme' }, matchedTitle: 'Acme AP-40 Pump' });
    expect(mockRefresh).toHaveBeenCalledWith('org1');
    mockGet.mockClear();
    mockRefresh.mockResolvedValue(null);
    expect(await enrichItemFromCatalog({ gtin: UPC }, 'org1')).toBeNull();
    expect(await enrichItemFromCatalog({ gtin: UPC }, null)).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('no part number is guessed from the title', async () => {
    answer(product());
    expect((await merge({ brand: 'Acme' })).epid).toBeUndefined();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('the same part number of another brand is looked up on its own, and a missing answer is asked again', async () => {
    answer(product());
    expect((await merge({ brand: 'Acme', mpn: 'AP-40' })).epid).toMatchObject({ value: '111', source: 'ebayCatalog' });
    expect((await merge({ brand: 'Bolt', mpn: 'AP-40' })).epid).toBeUndefined();
    await merge({ brand: 'Acme', mpn: 'AP-40' }); // cached
    expect(mockGet).toHaveBeenCalledTimes(2);
    await merge({ brand: 'Bolt', mpn: 'AP-40' }); // no match is not cached
    expect(mockGet).toHaveBeenCalledTimes(3);
  });

  it('fills an empty catalog number, never a typed value, and nothing on an item that is on eBay', async () => {
    const merged = {
      epid: { value: '111', source: 'ebayCatalog', confidence: 1 },
      brand: { value: 'Acme', source: 'ebayCatalog', confidence: 1 },
    };
    expect(planEnrichmentApply(merged, {}).apply).toEqual({ ebayEpid: '111', brand: 'Acme' });
    expect(planEnrichmentApply(merged, { ebayEpid: '999', brand: 'Bolt' }).apply).toEqual({});
    expect(planEnrichmentApply(merged, { userEditedFields: ['brand'] }).apply).toEqual({ ebayEpid: '111' });
    expect(planEnrichmentApply(merged, { onEbay: true })).toEqual({ apply: {}, suggestion: undefined });
  });
});
