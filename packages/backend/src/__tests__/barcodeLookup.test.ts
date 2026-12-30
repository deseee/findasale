/**
 * Barcode lookup: eBay is asked by product number (never by keyword plus a filter), and a product comes back only when the
 * listings agree on it or the one read in full states the scanned number. No network, no database.
 */
const mockLimited = jest.fn();
const mockTrack = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../lib/aiCostTracker', () => ({}));
jest.mock('../services/cloudAIService', () => ({ isAnthropicAvailable: () => false }));
jest.mock('../lib/ebayRateLimiter', () => ({ isEbayRateLimited: () => mockLimited(), trackEbayCall: () => mockTrack() }));
jest.mock('../controllers/ebayController', () => ({ getEbayAccessToken: async () => 'app', refreshEbayAccessToken: jest.fn() }));

import { lookupByBarcode, _clearBarcodeAnswers } from '../services/ebayCatalogLookup';
import { lookupBarcode } from '../controllers/barcodeController';

const UPC = '036000291452';
const EAN = '4006381333931';

const listing = (over: any = {}) => ({
  itemId: 'v1|100|0',
  title: 'Acme AP-40 Water Pump',
  epid: '111',
  leafCategoryIds: ['55'],
  categories: [{ categoryId: '55', categoryName: 'Pumps' }, { categoryId: '1', categoryName: 'Home' }],
  ...over,
});
const full = (over: any = {}) => ({
  itemId: 'v1|100|0',
  title: 'Acme AP-40 Water Pump',
  gtin: UPC,
  brand: 'Acme',
  mpn: 'AP-40',
  categoryId: '55',
  localizedAspects: [{ name: 'Item Weight', value: '2 lb' }, { name: 'Item Length', value: '10 in' }],
  image: { imageUrl: 'https://img.example/1.jpg' },
  ...over,
});

const realFetch = global.fetch;
const mockFetch = jest.fn();
const ok = (body: any) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
/** First answer: the search. Second: the listing read in full. */
const ebaySays = (listings: any[], item: any = full()) => {
  mockFetch.mockReset();
  mockFetch.mockResolvedValueOnce(ok({ itemSummaries: listings })).mockResolvedValueOnce(ok(item));
};
const askedPath = (call: number): string => decodeURIComponent(String(mockFetch.mock.calls[call][0]).split('path=')[1]);

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockReset();
  _clearBarcodeAnswers();
  mockLimited.mockReturnValue(false);
  (global as any).fetch = mockFetch;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => {
  (global as any).fetch = realFetch;
  jest.restoreAllMocks();
});

describe('a product number', () => {
  it('is asked for with the gtin parameter, then one listing is read in full; both calls are counted', async () => {
    ebaySays([listing(), listing({ itemId: 'v1|101|0' })]);
    const found = await lookupByBarcode(UPC, 'UPC');
    expect(askedPath(0)).toBe(`/buy/browse/v1/item_summary/search?gtin=${UPC}&limit=10`);
    expect(askedPath(1)).toBe('/buy/browse/v1/item/v1%7C100%7C0');
    expect(mockTrack).toHaveBeenCalledTimes(2);
    expect(found).toMatchObject({
      found: true, title: 'Acme AP-40 Water Pump', brand: 'Acme', mpn: 'AP-40', upc: UPC, ebayCategoryId: '55', ebayCategoryName: 'Pumps',
    });
    expect(found?.ean).toBeUndefined();
  });

  it('one listing is enough when it states the scanned number itself', async () => {
    ebaySays([listing()], full({ gtin: `0${UPC}` }));
    expect(await lookupByBarcode(UPC, 'UPC')).toMatchObject({ brand: 'Acme' });
  });

  it('one listing that states no number, or another one, is no match', async () => {
    ebaySays([listing()], full({ gtin: undefined }));
    expect(await lookupByBarcode(UPC, 'UPC')).toBeNull();
    _clearBarcodeAnswers();
    ebaySays([listing(), listing({ itemId: 'v1|101|0' })], full({ gtin: EAN }));
    expect(await lookupByBarcode(UPC, 'UPC')).toBeNull();
  });

  it('listings that disagree are no match, and nothing more is asked', async () => {
    ebaySays([listing(), listing({ itemId: 'v1|2|0', epid: '222', title: 'Red wool scarf' })]);
    expect(await lookupByBarcode(UPC, 'UPC')).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('takes the product most listings name, not the first one', async () => {
    ebaySays([
      listing({ itemId: 'v1|9|0', epid: '999', title: 'Red wool scarf' }),
      listing({ itemId: 'v1|10|0', epid: undefined, title: 'Pump, Acme AP-40, new' }),
      listing({ itemId: 'v1|11|0' }),
    ], full({ gtin: undefined }));
    expect(await lookupByBarcode(UPC, 'UPC')).toMatchObject({ brand: 'Acme' });
    expect(askedPath(1)).toBe('/buy/browse/v1/item/v1%7C10%7C0');
  });

  it('of the listings that agree, reads the one with the plainest full title, not the first one', async () => {
    ebaySays([
      listing({ itemId: 'v1|20|0', title: 'Acme pumps. Acme AP-40 Water Pump/Garden Hose set' }),
      listing({ itemId: 'v1|21|0', title: 'Acme Pump' }),
      listing({ itemId: 'v1|22|0', title: 'Acme AP-40 Water Pump' }),
      listing({ itemId: 'v1|23|0', title: 'Water Pump Acme AP-40 NEW' }),
    ]);
    await lookupByBarcode(UPC, 'UPC');
    expect(askedPath(1)).toBe('/buy/browse/v1/item/v1%7C22%7C0');
  });

  it('leaves out what the seller put before or after the name the other listings use', async () => {
    const titleFor = async (chosen: string, others: string[]) => {
      _clearBarcodeAnswers();
      // Every other listing is worse, so the chosen one is read
      ebaySays([listing({ itemId: 'v1|40|0', title: chosen }), ...others.map((title, i) => listing({ itemId: `v1|4${i + 1}|0`, title }))], full({ title: chosen }));
      return (await lookupByBarcode(UPC, 'UPC'))?.title;
    };
    const worse = ['Acme AP-40 Water Pump (Red) aa bb cc dd ee', 'Acme AP-40 Water Pump (Red) ff gg hh ii jj', 'Acme AP-40 Water Pump (Red) kk ll mm nn oo'];
    for (const [chosen, name] of [
      ['PSA Graded 9.8 A+ Acme AP-40 Water Pump', 'Acme AP-40 Water Pump'],
      ['Brand New Sealed Acme AP-40 Water Pump', 'Acme AP-40 Water Pump'],
      ['Rare "Acme AP-40" Water Pump', '"Acme AP-40" Water Pump'],
      ['Acme  AP-40 Water Pump 2-NIB-C250', 'Acme AP-40 Water Pump 2'],
      ['Acme AP-40 Water Pump Brand New Factory Sealed', 'Acme AP-40 Water Pump'],
      ['Acme AP-40 Water Pump (Red) (New, Sealed)', 'Acme AP-40 Water Pump (Red)'],
      ['Acme AP-40 Water Pump NEW', 'Acme AP-40 Water Pump'],
      ['Acme AP-40 Water Pump NEW FREE SHIPPING', 'Acme AP-40 Water Pump'],
      ['Free Shipping! Acme AP-40 Water Pump', 'Acme AP-40 Water Pump'],
      ['Acme AP-40 Water Pump BPA Free', 'Acme AP-40 Water Pump BPA Free'],
      ['Acme AP-40 Water Pump Pirate Ship', 'Acme AP-40 Water Pump Pirate Ship'],
    ]) expect(await titleFor(chosen, worse)).toBe(name);
    expect(await titleFor('Sealed Acme AP-40 Water Pump', worse.slice(0, 1))).toBe('Sealed Acme AP-40 Water Pump'); // two listings say too little
  });

  it('leaves a good title exactly as written: accents, signs, other scripts, and a number other sellers write differently', async () => {
    const titleFor = async (chosen: string, others: string[]) => {
      _clearBarcodeAnswers();
      ebaySays([chosen, ...others].map((title, i) => listing({ itemId: `v1|5${i}|0`, title })), full({ title: chosen }));
      return (await lookupByBarcode(UPC, 'UPC'))?.title;
    };
    for (const title of ['Édith Piaf Greatest Hits by Beyoncé', 'A Tour of C++', '#1 Dad Mug Ages 3+', '$100 Startup Book', '"Weird Al" Yankovic Alapalooza', '東京 Tokyo Guide Map 地図']) {
      expect(await titleFor(title, [title, title, title])).toBe(title);
    }
    // Others write the name in another way
    for (const [title, ...others] of [
      ['DVD Breaking Bad Season 2', 'Breaking Bad Second Season aa bb', 'Breaking Bad Season Two cc dd', 'Breaking Bad Season Two ee ff'],
      ['Final Fantasy VII', 'Final Fantasy 7 aa bb', 'Final Fantasy 7 cc dd', 'Final Fantasy ee ff'],
      ['Pok\u00e9mon Scarlet Nintendo Switch', 'Pok\u00e9mon Scarlet Nintendo Switch aa', 'Pokemon Scarlet Nintendo Switch bb', 'Pokemon Scarlet Nintendo Switch cc'],
      ['7 Wonders Duel Board Game', 'Seven Wonders Duel Board Game aa', 'Wonders Duel Board Game bb', 'Seven Wonders Duel Board Game cc'],
      ['The $100 Startup Book 1/2" x 30', 'Startup Book aa bb', 'Startup Book cc dd', 'Startup Book ee ff'],
      ['New Balance 990 Shoes', 'NB 990 Shoes aa', 'NB 990 Shoes bb', 'NB 990 Shoes cc'],
    ]) expect(await titleFor(title, others)).toBe(title);
  });

  it('a plainer title needs a majority of its own: two listings that state no number are not enough', async () => {
    const five = [
      listing({ itemId: 'v1|30|0', epid: undefined, title: 'Acme AP-40 Water Pump NEW' }),
      listing({ itemId: 'v1|31|0', epid: '111', title: 'Acme AP-40 Water Pump sealed' }),
      listing({ itemId: 'v1|32|0', epid: '222', title: 'Acme AP-40 Water Pump' }),
      listing({ itemId: 'v1|33|0', epid: '333', title: 'Red wool scarf' }),
      listing({ itemId: 'v1|34|0', epid: '444', title: 'Blue glass vase' }),
    ];
    ebaySays(five, full({ gtin: undefined }));
    await lookupByBarcode(UPC, 'UPC');
    expect(askedPath(1)).toBe('/buy/browse/v1/item/v1%7C30%7C0');
  });

  it('an EAN or ISBN comes back as an EAN; an ISBN-10 is asked for as its ISBN-13', async () => {
    ebaySays([listing()], full({ gtin: EAN }));
    expect(await lookupByBarcode(EAN, 'EAN-13')).toMatchObject({ ean: EAN, upc: undefined });
    ebaySays([listing()], full({ gtin: '9780306406157' }));
    expect(await lookupByBarcode('0306406152', 'ISBN')).toMatchObject({ ean: '9780306406157' });
    expect(askedPath(0)).toContain('gtin=9780306406157&');
  });

  it('a short-form UPC-E is asked for as the full UPC', async () => {
    ebaySays([], full());
    await lookupByBarcode('04252614', 'UPC'); // 0 42100 00526 4
    expect(askedPath(0)).toContain('gtin=042100005264&');
  });

  it('a misread number is never asked about', async () => {
    expect(await lookupByBarcode('036000291453', 'UPC')).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('text codes', () => {
  it('a web address or a bare number asks nothing', async () => {
    for (const code of ['https://example.com/a/b', 'www.example.com/x y', '1234567890']) {
      expect(await lookupByBarcode(code, 'QR')).toBeNull();
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('the first result of a text search is not taken on its own', async () => {
    ebaySays([listing(), listing({ itemId: 'v1|2|0' })]);
    expect(await lookupByBarcode('Acme AP-40', 'QR')).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('several listings of one catalog product that carry the whole text are a match', async () => {
    ebaySays([listing(), listing({ itemId: 'v1|2|0' }), listing({ itemId: 'v1|3|0' })]);
    const found = await lookupByBarcode('Acme AP-40', 'QR');
    expect(found).toMatchObject({ title: 'Acme AP-40 Water Pump' });
    expect(found?.upc).toBeUndefined();
    ebaySays([listing(), listing({ itemId: 'v1|2|0' }), listing({ itemId: 'v1|3|0' })]);
    expect(await lookupByBarcode('Acme AP-40 deluxe', 'QR')).toBeNull();
  });
});

describe('call counts', () => {
  it('the same barcode is asked about once, match or not; a failed call is asked again', async () => {
    ebaySays([listing()]);
    await lookupByBarcode(UPC, 'UPC');
    await lookupByBarcode(UPC, 'UPC');
    expect(mockFetch).toHaveBeenCalledTimes(2);

    mockFetch.mockReset();
    mockFetch.mockResolvedValue(ok({ total: 0 }));
    await lookupByBarcode(EAN, 'EAN');
    await lookupByBarcode(EAN, 'EAN');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    _clearBarcodeAnswers();
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}), text: async () => 'busy' });
    expect(await lookupByBarcode(EAN, 'EAN')).toBeNull();
    await lookupByBarcode(EAN, 'EAN');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('nothing is asked once the daily allowance is used', async () => {
    mockLimited.mockReturnValue(true);
    expect(await lookupByBarcode(UPC, 'UPC')).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });
});

describe('weight and size', () => {
  it("the item's own weight and size only go to the form a seller reviews, never straight into the shipping fields", async () => {
    ebaySays([listing()]);
    const unattended = await lookupByBarcode(UPC, 'UPC');
    expect([unattended?.weightOz, unattended?.lengthIn]).toEqual([undefined, undefined]);
    ebaySays([listing()]);
    expect(await lookupByBarcode(UPC, 'UPC', { includeItemMeasures: true })).toMatchObject({ weightOz: 32, lengthIn: 10 });
  });
});

describe('POST /api/barcode/lookup', () => {
  const call = async (body: any) => {
    const res: any = { statusCode: 200, body: undefined };
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    await lookupBarcode({ body } as any, res);
    return res;
  };

  it('answers 404 without a certain match, so the seller fills the item in', async () => {
    ebaySays([listing()], full({ gtin: undefined }));
    const res = await call({ code: UPC, codeType: 'UPC' });
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ found: false, code: UPC });
    expect(mockTrack).toHaveBeenCalledTimes(2);
  });

  it('answers with the product when it is certain', async () => {
    ebaySays([listing()]);
    const res = await call({ code: UPC, codeType: 'UPC' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ found: true, brand: 'Acme', weightOz: 32 });
  });
});
