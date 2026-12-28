/**
 * Reverb push and removal: an item has at most one listing (reverbConnector.ts upsertReverbListingForItem), auto-fanout
 * keeps the listing id, and removal uses the stored id. fetch is mocked; nothing reaches Reverb.
 */
const mockState: { item: any } = { item: null };
jest.mock('../../../lib/prisma', () => ({
  prisma: {
    item: {
      findUnique: jest.fn(async () => ({ ...mockState.item })),
      findFirst: jest.fn(async () => ({ ...mockState.item })),
      update: jest.fn(async ({ data }: any) => Object.assign(mockState.item, data)),
    },
    organizer: { findUnique: jest.fn(async () => ({ id: 'org_1', discogsAutoListEnabled: false, reverbAutoListEnabled: true })) },
    marketplaceAccount: { findFirst: jest.fn(async () => ({ id: 'acct_1', accessToken: 'tok' })), update: jest.fn(async () => ({})) },
  },
}));
jest.mock('../../../utils/tokenCrypto', () => ({ encryptToken: (t: string) => t, decryptToken: (t: string) => t }));
jest.mock('../../../middleware/auth', () => ({}));
jest.mock('../../bulkLot/bulkLotExportFilter', () => ({ marketplaceLotRefusal: jest.fn(async () => null) }));
jest.mock('../discogsListingConnector', () => ({ resolveDiscogsMatch: jest.fn(), upsertDiscogsListingForItem: jest.fn() }));

import { prisma } from '../../../lib/prisma';
import { upsertReverbListingForItem } from '../reverbConnector';
import { dispatchApiTierAutoFanout } from '../autoFanoutDispatcher';
import { pushItemToReverb, removeItemFromReverb } from '../../../controllers/reverbMarketplaceController';

const resp = (status: number, body: any) => ({ ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body });
const fetchMock = jest.fn();
(global as any).fetch = fetchMock;
/** Calls that change a listing; condition and category lookups are answered with a 500, which selects the built-in tables. */
const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => [init.method, new URL(url).pathname.replace('/api', ''), init.body ? JSON.parse(init.body) : null]);
let put: any;

const call = async (handler: any, body: unknown = {}) => {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await handler({ user: { id: 'u1' }, params: { id: 'item_1' }, body }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  put = resp(200, { listing: { id: 555, _links: { web: { href: 'https://example.com/item/555' } } } });
  fetchMock.mockImplementation(async (_url: string, init: any = {}) => {
    if (init.method === 'POST') return resp(201, { message: 'ok', listing: { id: 777 } });
    if (init.method === 'PUT') return put;
    if (init.method === 'DELETE') return resp(200, {});
    return resp(500, {});
  });
  mockState.item = {
    id: 'item_1', organizerId: 'org_1', status: 'AVAILABLE', draftStatus: 'PUBLISHED', listingType: 'FIXED', title: 'Fender Stratocaster', description: 'Guitar',
    category: 'Musical Instruments & Gear', tags: [], photoUrls: [], price: 500, currency: 'USD', reverbListingId: null, reverbListedAt: null,
  };
  for (const level of ['error', 'warn', 'log', 'info'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('upsertReverbListingForItem', () => {
  it('two pushes at once: one listing is made, the second updates it', async () => {
    const [a, b] = await Promise.all([upsertReverbListingForItem('org_1', 'item_1'), upsertReverbListingForItem('org_1', 'item_1')]);
    expect([a.action, b.action]).toEqual(['created', 'updated']);
    expect(writes().map(([m]) => m)).toEqual(['POST', 'PUT']);
    expect(mockState.item.reverbListingId).toBe('777');
  });

  it('an item already on Reverb is updated; it is published only when asked', async () => {
    mockState.item.reverbListingId = '555';
    const r = await upsertReverbListingForItem('org_1', 'item_1', { publish: false });
    expect(r).toMatchObject({ action: 'updated', listingId: '555', listing: { id: 555 } });
    await upsertReverbListingForItem('org_1', 'item_1', { publish: true });
    const price = { amount: '500.00', currency: 'USD' };
    expect(writes()).toEqual([['PUT', '/listings/555', { price }], ['PUT', '/listings/555', { price, publish: 'true' }]]);
  });

  it.each([404, 410])('a listing gone from Reverb (%i) is replaced', async (status) => {
    mockState.item.reverbListingId = '555';
    put = resp(status, { message: 'not found' });
    expect(await upsertReverbListingForItem('org_1', 'item_1')).toMatchObject({ action: 'created', listingId: '777' });
    expect(mockState.item.reverbListingId).toBe('777');
  });

  it('any other failure is an error and makes no second listing', async () => {
    mockState.item.reverbListingId = '555';
    put = resp(500, { message: 'try later' });
    await expect(upsertReverbListingForItem('org_1', 'item_1')).rejects.toMatchObject({ status: 500 });
    expect(writes().map(([m]) => m)).toEqual(['PUT']);
    expect(mockState.item.reverbListingId).toBe('555');
  });

  it('refuses an item that is not available, or not this organizer\'s', async () => {
    await expect(upsertReverbListingForItem('org_2', 'item_1')).rejects.toThrow('does not belong');
    mockState.item.status = 'SOLD';
    await expect(upsertReverbListingForItem('org_1', 'item_1')).rejects.toMatchObject({ status: 409 });
    expect(writes()).toEqual([]);
  });
});

it('auto-fanout stores the listing id it gets back', async () => {
  await dispatchApiTierAutoFanout('org_1', mockState.item);
  expect(writes()[0][2]).toMatchObject({ publish: 'true' });
  expect(mockState.item.reverbListingId).toBe('777');
});

describe('the routes', () => {
  it('push refuses a sold item', async () => {
    mockState.item.status = 'SOLD';
    const res = await call(pushItemToReverb);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('ITEM_NOT_AVAILABLE');
  });

  it('push answers with the listing the page reads', async () => {
    expect((await call(pushItemToReverb)).body).toMatchObject({ success: true, action: 'created', listing: { id: 777 } });
  });

  it('an unexpected failure answers the fixed message', async () => {
    (prisma.marketplaceAccount.findFirst as jest.Mock).mockRejectedValueOnce(new Error('internal detail'));
    const res = await call(pushItemToReverb);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: 'Failed to create Reverb listing' });
  });

  it('removal uses the stored id first, and the one sent only when none is stored', async () => {
    mockState.item.reverbListingId = '555';
    expect((await call(removeItemFromReverb, { reverbListingId: '999' })).statusCode).toBe(200);
    expect(mockState.item.reverbListingId).toBeNull();
    await call(removeItemFromReverb, { reverbListingId: '999' });
    expect(writes().map(([, url]) => url)).toEqual(['/listings/555', '/listings/999']);
    expect((await call(removeItemFromReverb)).statusCode).toBe(400);
  });
});
