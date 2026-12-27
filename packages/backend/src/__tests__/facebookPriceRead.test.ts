import { matchFacebookPrices, sanitizeFacebookPrices } from '../services/facebookPriceRead';

const mockPrisma: any = {
  organizer: { findUnique: jest.fn() },
  item: { findMany: jest.fn(), updateMany: jest.fn() },
  marketplaceListingJob: { findMany: jest.fn() },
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

import { reportFacebookPrices } from '../controllers/extensionController';

const LONG = 'Nintendo Power Mag. Hybrid Heaven Vol#123 Aug 99-Pok\u00e9mon Comic & sticker book abc'; // 80 characters or close to it
const items = [{ id: 'board', title: 'Wii Balance Board' }, { id: 'sign', title: 'Framed Sign  Egyptian Theme' }, { id: 'a', title: 'Brass Lamp' }, { id: 'b', title: 'Brass Lamp' }, { id: 'long', title: LONG }];

describe('matching what Facebook shows', () => {
  const match = (...e: Array<[string, number]>) => Object.fromEntries(matchFacebookPrices(items, e.map(([title, price]) => ({ title, price }))));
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
  it('drops entries without a usable price or name', () => {
    expect(sanitizeFacebookPrices([{ title: 'x', price: '5' }, { title: 'x', price: NaN }, { price: 5 }, null, { title: 'x', price: 4.99 }])).toEqual([{ title: 'x', price: 5 }]);
    expect(sanitizeFacebookPrices('nope')).toEqual([]);
  });
});

describe('POST facebook-prices', () => {
  const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
  const run = async (listings: unknown, remoteListingId: string | null = null, live = true) => {
    mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'o1' });
    mockPrisma.item.findMany.mockResolvedValue([
      { id: 'board', title: 'Wii Balance Board', price: 19.99, marketplaceListedPrice: 15 },
      { id: 'same', title: 'Steam Link', price: 21.99, marketplaceListedPrice: 22 },
    ]);
    mockPrisma.item.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.marketplaceListingJob.findMany.mockResolvedValue(live
      ? [{ itemId: 'board', action: 'POST', status: 'POSTED', platform: 'FACEBOOK', remoteListingId, syncedQuantity: null, createdAt: new Date(), lastErrorMessage: null }]
      : []);
    const r = res();
    await reportFacebookPrices({ user: { id: 'u1' }, body: { listings } } as any, r);
    return r.json.mock.calls[0][0];
  };
  beforeEach(() => jest.clearAllMocks());

  it('an item whose Facebook price now matches stops waiting', async () => {
    expect(await run([{ title: 'Wii Balance Board', price: 20 }])).toEqual({ matched: 1, corrected: 0 });
    expect(mockPrisma.item.updateMany).toHaveBeenCalledWith({ where: { id: 'board', marketplaceListedPrice: 15 }, data: { marketplaceListedPrice: 20 } });
  });
  it('the web card can say so for one item', async () => {
    expect(await run([{ itemId: 'board', price: 20 }])).toEqual({ matched: 1, corrected: 0 });
  });
  it('still at the recorded price: nothing changes', async () => {
    expect(await run([{ title: 'Wii Balance Board', price: 15 }])).toEqual({ matched: 0, corrected: 0 });
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });
  it('some other price is recorded for the manual list, never for a listing that would be edited automatically', async () => {
    expect(await run([{ title: 'Wii Balance Board', price: 18 }])).toEqual({ matched: 0, corrected: 1 });
    jest.clearAllMocks();
    expect(await run([{ title: 'Wii Balance Board', price: 18 }], '123456789012')).toEqual({ matched: 0, corrected: 0 });
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });
  it('an item not waiting for a price change, or not live on Facebook, is left alone', async () => {
    expect(await run([{ title: 'Steam Link', price: 5 }])).toEqual({ matched: 0, corrected: 0 });
    expect(await run([{ title: 'Wii Balance Board', price: 20 }], null, false)).toEqual({ matched: 0, corrected: 0 });
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });
});
