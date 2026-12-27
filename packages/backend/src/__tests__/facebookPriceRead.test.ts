import { matchFacebookPrices, sanitizeFacebookPrices } from '../services/facebookPriceRead';

const mockPrisma: any = {
  organizer: { findUnique: jest.fn() },
  item: { findMany: jest.fn(), updateMany: jest.fn() },
  marketplaceListingJob: { findMany: jest.fn(), updateMany: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn() }));
jest.mock('../utils/cloudinaryWatermark', () => ({ getWatermarkedUrlWithQR: (u: string) => u, ensureQrCodeAsset: jest.fn() }));
jest.mock('../utils/watermarkPolicy', () => ({ canRemoveWatermark: () => true }));
jest.mock('../controllers/ebayController', () => ({ applyNeverShippableOverride: jest.fn(), computeEffectivePackageWeight: jest.fn() }));
jest.mock('../services/facebookNativeSaleService', () => ({ commitFacebookNativeSale: jest.fn() }));
jest.mock('../services/vintedBundleOrderService', () => ({ reportVintedBundleOrder: jest.fn() }));
jest.mock('../services/messageAutosendService', () => ({ decideMessageAutosend: jest.fn() }));
jest.mock('../services/ebayRateEstimateService', () => ({
  ...jest.requireActual('../services/ebayRateEstimateService'),
  computeCheapestForOrigin: jest.fn(),
}));

import { getPendingUpdates, reportFacebookPrices } from '../controllers/extensionController';

const LONG = 'Nintendo Power Mag. Hybrid Heaven Vol#123 Aug 99-Pok\u00e9mon Comic & sticker book abc'; // 80 characters or close to it
const items = [{ id: 'board', title: 'Wii Balance Board' }, { id: 'sign', title: 'Framed Sign  Egyptian Theme' }, { id: 'a', title: 'Brass Lamp' }, { id: 'b', title: 'Brass Lamp' }, { id: 'long', title: LONG }];

describe('matching what Facebook shows', () => {
  const match = (...e: Array<[string, number]>) => Object.fromEntries([...matchFacebookPrices(items, e.map(([title, price]) => ({ title, price })))].map(([id, seen]) => [id, seen.price]));
  it('matches the exact title, whatever its case and spacing', () => {
    expect(match(['wii balance board', 20], ['Framed Sign Egyptian Theme', 159])).toEqual({ board: 20, sign: 159 });
  });
  it('matches a title FindA.Sale cut at 80 characters, not a merely similar one', () => {
    expect(LONG.length).toBeGreaterThanOrEqual(75);
    expect(match([`${LONG} and more`, 13], ['Wii Balance Board, White', 9])).toEqual({ long: 13 });
  });
  it('records nothing when two listings or two items share the title', () => {
    expect(match(['Wii Balance Board', 20], ['Wii Balance Board', 15], ['Brass Lamp', 65])).toEqual({});
  });
  it('a saved listing id decides, also between twins', () => {
    const twins = [{ id: 'a', title: 'Brass Lamp', listingId: '1111111' }, { id: 'b', title: 'Brass Lamp', listingId: '2222222' }];
    const cards = [{ title: 'Brass Lamp', price: 65, listingId: '2222222' }, { title: 'Brass Lamp', price: 85, listingId: '1111111' }];
    expect(Object.fromEntries(matchFacebookPrices(twins, cards))).toEqual({ a: { price: 85, listingId: '1111111' }, b: { price: 65, listingId: '2222222' } });
  });
  it('keeps a listing id only when it is one', () => {
    expect(sanitizeFacebookPrices([{ title: 'x', price: 5, listingId: '1234567890' }, { title: 'y', price: 5, listingId: 'abc' }, { title: 'z', price: 5, listingId: 1234567890 }]))
      .toEqual([{ title: 'x', price: 5, listingId: '1234567890' }, { title: 'y', price: 5 }, { title: 'z', price: 5 }]);
  });
  it('drops entries without a usable price or name', () => {
    expect(sanitizeFacebookPrices([{ title: 'x', price: '5' }, { title: 'x', price: NaN }, { price: 5 }, null, { title: 'x', price: 4.99 }])).toEqual([{ title: 'x', price: 5 }]);
    expect(sanitizeFacebookPrices('nope')).toEqual([]);
  });
});

const response = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const post = (itemId: string, over: Record<string, unknown> = {}) => ({
  id: `job_${itemId}`, itemId, action: 'POST', status: 'POSTED', platform: 'FACEBOOK', remoteListingId: null, syncedQuantity: null, createdAt: new Date(), lastErrorMessage: null, ...over,
});

describe('POST facebook-prices', () => {
  const run = async (listings: unknown, jobs: any[] = [post('board'), post('same')]) => {
    mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'o1' });
    mockPrisma.item.findMany.mockResolvedValue([
      { id: 'board', title: 'Wii Balance Board', price: 19.99, marketplaceListedPrice: 15, stockTotal: 1, stockSold: 0 },
      { id: 'same', title: 'Steam Link', price: 21.99, marketplaceListedPrice: 22, stockTotal: 3, stockSold: 1 },
    ]);
    mockPrisma.item.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.marketplaceListingJob.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.marketplaceListingJob.findMany.mockResolvedValue(jobs);
    const r = response();
    await reportFacebookPrices({ user: { id: 'u1' }, body: { listings } } as any, r);
    return r.json.mock.calls[0][0];
  };
  const links = () => mockPrisma.marketplaceListingJob.updateMany.mock.calls.map((c: any[]) => c[0]);
  beforeEach(() => jest.clearAllMocks());

  it('an item whose Facebook price now matches stops waiting', async () => {
    expect(await run([{ title: 'Wii Balance Board', price: 20 }])).toEqual({ matched: 1, corrected: 0, linked: 0 });
    expect(mockPrisma.item.updateMany).toHaveBeenCalledWith({ where: { id: 'board', marketplaceListedPrice: 15 }, data: { marketplaceListedPrice: 20 } });
  });
  it('the web card can say so for one item', async () => {
    expect(await run([{ itemId: 'board', price: 20 }])).toEqual({ matched: 1, corrected: 0, linked: 0 });
  });
  it('still at the recorded price: nothing changes', async () => {
    expect(await run([{ title: 'Wii Balance Board', price: 15 }])).toEqual({ matched: 0, corrected: 0, linked: 0 });
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });
  it('a listing that never got a price change is seen as behind, although the site thought it was right', async () => {
    expect(await run([{ title: 'Steam Link', price: 28 }])).toEqual({ matched: 0, corrected: 1, linked: 0 });
    expect(mockPrisma.item.updateMany).toHaveBeenCalledWith({ where: { id: 'same', marketplaceListedPrice: 22 }, data: { marketplaceListedPrice: 28 } });
  });
  it('saves the listing id, with the stock of that day as the starting quantity', async () => {
    expect(await run([{ title: 'Steam Link', price: 22, listingId: '2222222' }])).toEqual({ matched: 0, corrected: 0, linked: 1 });
    expect(links()).toEqual([{ where: { id: 'job_same', remoteListingId: null }, data: { remoteListingId: '2222222', syncedQuantity: 2 } }]);
  });
  it('a recorded quantity is kept, and a saved id that is still on the page is not written again', async () => {
    await run([{ title: 'Steam Link', price: 22, listingId: '2222222' }], [post('same', { syncedQuantity: 1 })]);
    expect(links()[0].data).toEqual({ remoteListingId: '2222222' });
    jest.clearAllMocks();
    expect(await run([{ title: 'Steam Link', price: 22, listingId: '2222222' }], [post('same', { remoteListingId: '2222222' })])).toEqual({ matched: 0, corrected: 0, linked: 0 });
    expect(links()).toEqual([]);
  });
  it('a listing relisted by hand gets its new id', async () => {
    await run([{ title: 'Steam Link', price: 22, listingId: '3333333' }], [post('same', { remoteListingId: '2222222', syncedQuantity: 1 })]);
    expect(links()).toEqual([{ where: { id: 'job_same', remoteListingId: '2222222' }, data: { remoteListingId: '3333333' } }]);
  });
  it('one listing is never attached to two items', async () => {
    await run([{ title: 'Steam Link', price: 22, listingId: '1111111' }], [post('board', { remoteListingId: '1111111' }), post('same')]);
    expect(links()).toEqual([]);
  });
  it('an item not live on Facebook is left alone', async () => {
    expect(await run([{ title: 'Wii Balance Board', price: 20, listingId: '1111111' }], [])).toEqual({ matched: 0, corrected: 0, linked: 0 });
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
    expect(links()).toEqual([]);
  });
});

describe('after the read, a price change takes the normal route', () => {
  beforeEach(() => jest.clearAllMocks());
  const load = async (jobs: any[]) => {
    mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'o1', pausedMarketplaces: [] });
    mockPrisma.item.findMany.mockResolvedValue([
      { id: 'small', title: 'Record', price: 8.99, marketplaceListedPrice: 10, stockTotal: 1, stockSold: 0 },
      { id: 'big', title: 'Printer', price: 2969.99, marketplaceListedPrice: 3300, stockTotal: 1, stockSold: 0 },
      { id: 'right', title: 'Sign', price: 200, marketplaceListedPrice: 200, stockTotal: 1, stockSold: 0 },
    ]);
    mockPrisma.marketplaceListingJob.findMany.mockResolvedValue(jobs);
    const r = response();
    await getPendingUpdates({ user: { id: 'u1', emailVerified: true, role: 'ORGANIZER' } } as any, r);
    return r.json.mock.calls[0][0].items.map((i: any) => [i.id, i.newPrice, i.remoteListingId]);
  };
  it('with a saved listing id it is offered to the extension, the biggest first', async () => {
    const jobs = ['small', 'big', 'right'].map((id, n) => post(id, { remoteListingId: `${n + 1}000000`, syncedQuantity: 1 }));
    expect(await load(jobs)).toEqual([['big', 2970, '2000000'], ['small', 9, '1000000']]);
  });
  it('without one nothing is offered', async () => {
    expect(await load(['small', 'big', 'right'].map((id) => post(id)))).toEqual([]);
  });
});
