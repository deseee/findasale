/**
 * Bulk item routes (POST /api/items/bulk and POST /api/items/bulk/photos), item editor unification Wave 1 (W1-1C).
 *
 * Covers:
 *   - lastEditedAt is stamped on every organizer bulk write (price, price_adjust, category, eBay category, tags,
 *     isActive, photos);
 *   - bulk price writes set priceUpdatedAt only for items whose price really changes, and ebaySyncState PENDING
 *     only for the eBay-listed subset of those (via a second updateMany scoped to the authorized ids);
 *   - the per-item ownership check is default-deny: another organizer's items are rejected, saleless inventory
 *     items owned by the caller succeed, saleless inventory items owned by someone else (or with no owner) are
 *     denied, and a database error during the check is a 500, never an implicit allow.
 *
 * Express Router is a recording stub; the route handler is invoked directly with a fake request and response.
 * Prisma is an in-memory jest stand-in (the route loads it through both '../index' and '../lib/prisma').
 */
const mockRoutes: Array<{ method: string; path: string; handlers: any[] }> = [];
jest.mock('express', () => {
  const Router = () => {
    const r: any = {};
    for (const m of ['get', 'post', 'put', 'delete', 'patch', 'use']) {
      r[m] = (path: unknown, ...handlers: any[]) => {
        mockRoutes.push({ method: m, path: String(path), handlers });
        return r;
      };
    }
    return r;
  };
  return { __esModule: true, default: { Router }, Router };
});

jest.mock('multer', () => {
  const passthrough = () => (_req: unknown, _res: unknown, next: () => void) => next();
  const multerFn: any = () => ({ single: passthrough, array: passthrough, fields: passthrough, any: passthrough, none: passthrough });
  multerFn.memoryStorage = () => ({});
  return { __esModule: true, default: multerFn };
});

const mockPrisma: any = {
  $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
  $queryRaw: jest.fn(async () => []),
  item: {
    findMany: jest.fn(),
    findUnique: jest.fn(async () => null),
    updateMany: jest.fn(),
    update: jest.fn(),
    deleteMany: jest.fn(),
  },
  marketplaceListingJob: {
    findMany: jest.fn(),
  },
  organizer: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
  },
  // 2026-10-29: bulk price writes record ItemPriceHistory (utils/itemPriceHistory.ts).
  itemPriceHistory: {
    create: jest.fn(async () => ({})),
  },
};
jest.mock('../index', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));

jest.mock('../middleware/auth', () => ({
  __esModule: true,
  authenticate: (_req: unknown, _res: unknown, next: () => void) => next(),
  optionalAuthenticate: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.mock('../middleware/requireTier', () => ({
  __esModule: true,
  requireTier: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.mock('../middleware/rateLimiter', () => ({
  __esModule: true,
  itemEndpointLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  bulkItemsLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

// Modules the route file imports but these tests never exercise: every export is an auto-created jest.fn.
const mockProxyFactory = () => {
  const target: any = { __esModule: true };
  return new Proxy(target, {
    get: (obj, prop) => {
      if (typeof prop === 'symbol') return undefined;
      if (!(prop in obj)) obj[prop] = jest.fn();
      return obj[prop];
    },
  });
};
jest.mock('../controllers/itemController', () => mockProxyFactory());
jest.mock('../controllers/ebayController', () => mockProxyFactory());
jest.mock('../controllers/labelController', () => mockProxyFactory());
jest.mock('../controllers/reanalyzeController', () => mockProxyFactory());
jest.mock('../controllers/searchController', () => mockProxyFactory());
jest.mock('../controllers/valuationController', () => mockProxyFactory());
jest.mock('../services/shopifyService', () => mockProxyFactory());
jest.mock('../services/marketplace/discogsListingConnector', () => mockProxyFactory());
jest.mock('../services/marketplace/reverbConnector', () => mockProxyFactory());
jest.mock('../services/marketplace/etsyConnector', () => mockProxyFactory());
jest.mock('../services/itemDeletionService', () => mockProxyFactory());
jest.mock('../services/facebookNudgeService', () => mockProxyFactory());
jest.mock('../utils/actingOrganizer', () => mockProxyFactory());
jest.mock('../middleware/accountAgeGate', () => mockProxyFactory());
jest.mock('../middleware/bidRateLimiter', () => mockProxyFactory());

import itemsRouter from '../routes/items';

void itemsRouter; // referenced so the import (and the route registration it performs) is not elided

const findHandler = (method: string, path: string) => {
  const route = mockRoutes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`route not registered: ${method} ${path}`);
  return route.handlers[route.handlers.length - 1] as (req: any, res: any) => Promise<unknown>;
};

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: unknown) => {
    res.body = body;
    return res;
  });
  return res;
};

const CALLER = 'user-1';
const makeReq = (body: unknown, userId: string = CALLER, roles: string[] = ['ORGANIZER']) => ({
  user: { id: userId, roles, role: roles[0] },
  body,
});

const organizerRow = (id: string, userId: string) => ({ id, userId, subscriptionTier: 'SIMPLE', lat: null, lng: null });

const saleItem = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'AVAILABLE',
  price: 10,
  category: 'furniture',
  tags: [] as string[],
  photoUrls: [] as string[],
  ebayOfferId: null,
  ebayListingId: null,
  saleId: 'sale-1',
  consignorId: null,
  vendorBoothId: null,
  organizerId: 'org-1',
  sale: { organizer: organizerRow('org-1', CALLER) },
  ...over,
});

const foreignSaleItem = (id: string, over: Record<string, unknown> = {}) =>
  saleItem(id, { saleId: 'sale-9', organizerId: 'org-9', sale: { organizer: organizerRow('org-9', 'user-9') }, ...over });

const inventoryItem = (id: string, organizerId: string | null, over: Record<string, unknown> = {}) =>
  saleItem(id, { saleId: null, sale: null, organizerId, ...over });

const updateManyCalls = () => mockPrisma.item.updateMany.mock.calls.map((c: any[]) => c[0]);
const updateCalls = () => mockPrisma.item.update.mock.calls.map((c: any[]) => c[0]);
const noWrites = () => {
  expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  expect(mockPrisma.item.update).not.toHaveBeenCalled();
  expect(mockPrisma.item.deleteMany).not.toHaveBeenCalled();
};

let bulk: (req: any, res: any) => Promise<unknown>;
let bulkPhotos: (req: any, res: any) => Promise<unknown>;

beforeAll(() => {
  bulk = findHandler('post', '/bulk');
  bulkPhotos = findHandler('post', '/bulk/photos');
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.item.findMany.mockReset();
  mockPrisma.item.updateMany.mockReset().mockResolvedValue({ count: 0 });
  mockPrisma.item.update.mockReset().mockResolvedValue({});
  mockPrisma.item.deleteMany.mockReset().mockResolvedValue({ count: 0 });
  mockPrisma.organizer.findFirst.mockReset();
  mockPrisma.organizer.findUnique.mockReset();
});

describe('POST /bulk: lastEditedAt stamping', () => {
  it('stamps lastEditedAt on a category write and does not touch price fields', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a'), saleItem('b')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'category', value: 'Furniture' }), res);
    expect(res.statusCode).toBe(200);
    const calls = updateManyCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].where).toEqual({ id: { in: ['a', 'b'] } });
    expect(calls[0].data).toEqual({ category: 'furniture', lastEditedAt: expect.any(Date) });
    expect(calls[0].data).not.toHaveProperty('priceUpdatedAt');
  });

  it('stamps lastEditedAt on an isActive write', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'isActive', value: false }), res);
    expect(res.statusCode).toBe(200);
    expect(updateManyCalls()[0].data).toEqual({ isActive: false, lastEditedAt: expect.any(Date) });
  });

  it('stamps lastEditedAt on a tags write', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { tags: ['walnut'] })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'tags', value: { action: 'add', tags: ['oak'] } }), res);
    expect(res.statusCode).toBe(200);
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].where).toEqual({ id: 'a' });
    expect(calls[0].data.tags).toEqual(['walnut', 'oak']);
    expect(calls[0].data.lastEditedAt).toEqual(expect.any(Date));
  });

  it('stamps lastEditedAt on a status write', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'status', value: 'RESERVED' }), res);
    expect(res.statusCode).toBe(200);
    expect(updateManyCalls()[0].data).toEqual({ status: 'RESERVED', lastEditedAt: expect.any(Date) });
  });

  it('stamps lastEditedAt on backgroundRemoved and draftStatus writes', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a')]);
    await bulk(makeReq({ itemIds: ['a'], operation: 'backgroundRemoved', value: true }), makeRes());
    await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'PENDING_REVIEW' }), makeRes());
    const calls = updateManyCalls();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.data.lastEditedAt).toEqual(expect.any(Date));
    }
  });

  it('attaching a consignor puts their current terms on items that move, and leaves the terms of items that are already theirs', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'org-1', subscriptionTier: 'TEAMS' });
    mockPrisma.organizerWorkspace = { findFirst: jest.fn(async () => ({ id: 'ws-1' })) };
    mockPrisma.consignor = {
      findFirst: jest.fn(async () => ({ id: 'con-1' })),
      findUnique: jest.fn(async () => ({ id: 'con-1', currentTermsId: 'terms-now' })),
    };
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a'), saleItem('b', { consignorId: 'con-1' }), saleItem('c', { consignorId: 'con-2' })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b', 'c'], operation: 'consignor', value: { consignorId: 'con-1' } }), res);
    expect(res.statusCode).toBe(200);
    const calls = updateManyCalls();
    expect(calls[0]).toEqual({
      where: { id: { in: ['a', 'c'] } },
      data: { consignorId: 'con-1', consignorTermsId: 'terms-now', lastEditedAt: expect.any(Date) },
    });
    expect(calls[1]).toEqual({ where: { id: { in: ['b'] } }, data: { lastEditedAt: expect.any(Date) } });
  });

  it('a dry run writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'price', value: 12, dryRun: true }), res);
    expect(res.statusCode).toBe(200);
    noWrites();
  });
});

describe('POST /bulk: eBay category operations', () => {
  it('writes ebayCategoryId and ebayCategoryName, trimmed and stamped, for authorized ids only', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a'), saleItem('b')]);
    const resId = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'ebayCategoryId', value: ' 3858 ' }), resId);
    const resName = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'ebayCategoryName', value: '  Guitar Amplifiers ' }), resName);
    expect(resId.statusCode).toBe(200);
    expect(resName.statusCode).toBe(200);
    expect(resId.body).toEqual(expect.objectContaining({ operation: 'ebayCategoryId', succeeded: ['a', 'b'] }));
    expect(resName.body).toEqual(expect.objectContaining({ operation: 'ebayCategoryName', succeeded: ['a', 'b'] }));
    const calls = updateManyCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0].where).toEqual({ id: { in: ['a', 'b'] } });
    expect(calls[0].data).toEqual({ ebayCategoryId: '3858', lastEditedAt: expect.any(Date) });
    expect(calls[1].data).toEqual({ ebayCategoryName: 'Guitar Amplifiers', lastEditedAt: expect.any(Date) });
  });

  it('rejects bad eBay category values with 400 and writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a')]);
    const cases: Array<[string, unknown]> = [
      ['ebayCategoryId', 3858],
      ['ebayCategoryId', '   '],
      ['ebayCategoryId', 'not a valid id!'],
      ['ebayCategoryId', '1'.repeat(33)],
      ['ebayCategoryId', '1'.repeat(11)], // eBay leaf category ids are 1 to 10 digits
      ['ebayCategoryId', 'A123'], // letters rejected
      ['ebayCategoryId', '12-34'], // dashes rejected
      ['ebayCategoryId', '12_34'], // underscores rejected
      ['ebayCategoryId', '-5'],
      ['ebayCategoryId', '3858.5'],
      ['ebayCategoryName', ''],
      ['ebayCategoryName', 'x'.repeat(201)],
      ['ebayCategoryName', 'bad\u0007name'],
    ];
    for (const [operation, value] of cases) {
      const res = makeRes();
      await bulk(makeReq({ itemIds: ['a'], operation, value }), res);
      expect(res.statusCode).toBe(400);
    }
    noWrites();
  });

  it('accepts a 1 to 10 digit ebayCategoryId, including leading zeros, and rejects a dry run with a bad id', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a')]);
    for (const good of ['1', '0123', '9'.repeat(10)]) {
      mockPrisma.item.updateMany.mockClear();
      const res = makeRes();
      await bulk(makeReq({ itemIds: ['a'], operation: 'ebayCategoryId', value: good }), res);
      expect(res.statusCode).toBe(200);
      expect(updateManyCalls()[0].data.ebayCategoryId).toBe(good);
    }
    mockPrisma.item.updateMany.mockClear();
    const dry = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'ebayCategoryId', value: 'abc', dryRun: true }), dry);
    expect(dry.statusCode).toBe(400);
    noWrites();
  });

  it('does not write eBay category for another organizer\'s item', async () => {
    mockPrisma.item.findMany.mockResolvedValue([foreignSaleItem('x')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['x'], operation: 'ebayCategoryId', value: '3858' }), res);
    expect(res.statusCode).toBe(404);
    noWrites();
  });
});

describe('POST /bulk: price writes (priceUpdatedAt and eBay PENDING)', () => {
  it('price: priceUpdatedAt for changed items only, PENDING for the changed eBay-listed subset only', async () => {
    mockPrisma.item.findMany.mockResolvedValue([
      saleItem('plain', { price: 10 }), // changes, not on eBay
      saleItem('listing', { price: 10, ebayListingId: 'L1' }), // changes, eBay listing
      saleItem('offer', { price: 10, ebayOfferId: 'O1' }), // changes, eBay offer
      saleItem('same', { price: 25.5, ebayListingId: 'L2' }), // already 25.5: not a price change
    ]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain', 'listing', 'offer', 'same'], operation: 'price', value: 25.5 }), res);
    expect(res.statusCode).toBe(200);

    const calls = updateManyCalls();
    const changedWrite = calls.find((c: any) => c.data.priceUpdatedAt);
    expect(changedWrite).toBeDefined();
    expect(changedWrite.where).toEqual({ id: { in: ['plain', 'listing', 'offer'] } });
    expect(changedWrite.data).toEqual({
      price: 25.5,
      priceUpdatedAt: expect.any(Date),
      // 2026-10-29: same anchors as updateItem (markdown anchor follows the price, original price resets).
      priceBeforeMarkdown: 25.5,
      markdownApplied: false,
      originalPrice: 25.5,
      lastEditedAt: expect.any(Date),
    });
    expect(mockPrisma.itemPriceHistory.create.mock.calls.map((c: any[]) => c[0].data.itemId).sort()).toEqual(['listing', 'offer', 'plain']);

    const unchangedWrite = calls.find((c: any) => c.data.price === 25.5 && !c.data.priceUpdatedAt);
    expect(unchangedWrite).toBeDefined();
    expect(unchangedWrite.where).toEqual({ id: { in: ['same'] } });
    expect(unchangedWrite.data.lastEditedAt).toEqual(expect.any(Date));

    const pendingWrites = calls.filter((c: any) => c.data.ebaySyncState === 'PENDING');
    expect(pendingWrites).toHaveLength(1);
    expect(pendingWrites[0].where).toEqual({ id: { in: ['listing', 'offer'] } });
    expect(pendingWrites[0].data).toEqual({ ebaySyncState: 'PENDING', ebaySyncAttempts: 0, ebaySyncFailureReason: null });
  });

  it('price: no PENDING write when no changed item is on eBay', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('plain', { price: 10 })]);
    await bulk(makeReq({ itemIds: ['plain'], operation: 'price', value: 12 }), makeRes());
    const calls = updateManyCalls();
    expect(calls.filter((c: any) => c.data.ebaySyncState)).toHaveLength(0);
    expect(calls[0].data.priceUpdatedAt).toEqual(expect.any(Date));
    expect(calls[0].data.lastEditedAt).toEqual(expect.any(Date));
  });

  it('price_adjust: stamps priceUpdatedAt and lastEditedAt, PENDING only for the eBay-listed item', async () => {
    mockPrisma.item.findMany.mockResolvedValue([
      saleItem('plain', { price: 10 }),
      saleItem('listing', { price: 20, ebayListingId: 'L1' }),
    ]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain', 'listing'], operation: 'price_adjust', value: 10 }), res);
    expect(res.statusCode).toBe(200);

    const updates = updateCalls();
    expect(updates).toHaveLength(2);
    const plain = updates.find((u: any) => u.where.id === 'plain');
    const listing = updates.find((u: any) => u.where.id === 'listing');
    expect(plain.data).toEqual({ price: 11, priceUpdatedAt: expect.any(Date), priceBeforeMarkdown: 11, markdownApplied: false, originalPrice: 11, lastEditedAt: expect.any(Date) });
    expect(listing.data).toEqual({ price: 22, priceUpdatedAt: expect.any(Date), priceBeforeMarkdown: 22, markdownApplied: false, originalPrice: 22, lastEditedAt: expect.any(Date) });
    expect(mockPrisma.itemPriceHistory.create).toHaveBeenCalledWith({ data: { itemId: 'plain', price: 11, changedBy: 'organizer', note: 'Bulk price adjust +10%' } });

    const pendingWrites = updateManyCalls();
    expect(pendingWrites).toHaveLength(1);
    expect(pendingWrites[0].where).toEqual({ id: { in: ['listing'] } });
    expect(pendingWrites[0].data).toEqual({ ebaySyncState: 'PENDING', ebaySyncAttempts: 0, ebaySyncFailureReason: null });
  });

  it('price on a marked-down item replaces the markdown (2026-10-29 owner report)', async () => {
    mockPrisma.item.findMany.mockResolvedValue([
      saleItem('marked', { price: 0.99, markdownApplied: true }),
      saleItem('plain', { price: 2 }),
    ]);
    await bulk(makeReq({ itemIds: ['marked', 'plain'], operation: 'price', value: 1.19 }), makeRes());
    const calls = updateManyCalls().filter((c: any) => c.data.priceUpdatedAt);
    const marked = calls.find((c: any) => c.where.id.in.includes('marked'));
    const plain = calls.find((c: any) => c.where.id.in.includes('plain'));
    expect(marked.where).toEqual({ id: { in: ['marked'] } });
    expect(marked.data).toMatchObject({ price: 1.19, markdownApplied: false, priceBeforeMarkdown: null, originalPrice: 1.19 });
    expect(plain.data).toMatchObject({ price: 1.19, markdownApplied: false, priceBeforeMarkdown: 1.19 });
  });

  it('price_adjust: an unchanged result (price 0) does not stamp priceUpdatedAt or set PENDING', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('zero', { price: 0 })]);
    await bulk(makeReq({ itemIds: ['zero'], operation: 'price_adjust', value: 10 }), makeRes());
    const updates = updateCalls();
    expect(updates).toHaveLength(1);
    expect(updates[0].data).not.toHaveProperty('priceUpdatedAt');
    expect(updates[0].data.lastEditedAt).toEqual(expect.any(Date));
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });
});

describe('POST /bulk: eBay minimum price floor ($0.99)', () => {
  const FLOOR_REASON = 'eBay minimum price is $0.99';

  it('price: eBay-listed items below 0.99 are skipped (not written), non-eBay items still written', async () => {
    mockPrisma.item.findMany.mockResolvedValue([
      saleItem('plain', { price: 10 }),
      saleItem('listing', { price: 10, ebayListingId: 'L1' }),
      saleItem('offer', { price: 10, ebayOfferId: 'O1' }),
    ]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain', 'listing', 'offer'], operation: 'price', value: 0.5 }), res);
    expect(res.statusCode).toBe(207);
    expect(res.body.succeeded).toEqual(['plain']);
    expect(res.body.skipped).toEqual([
      { itemId: 'listing', reason: FLOOR_REASON },
      { itemId: 'offer', reason: FLOOR_REASON },
    ]);
    const calls = updateManyCalls();
    const priceWrites = calls.filter((c: any) => c.data.price !== undefined);
    expect(priceWrites).toHaveLength(1);
    expect(priceWrites[0].where).toEqual({ id: { in: ['plain'] } });
    // no eBay item was written or marked PENDING
    expect(calls.filter((c: any) => c.data.ebaySyncState)).toHaveLength(0);
  });

  it('price: exactly 0.99 is allowed for an eBay-listed item', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('listing', { price: 10, ebayListingId: 'L1' })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['listing'], operation: 'price', value: 0.99 }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.skipped).toBeUndefined();
    expect(res.body.succeeded).toEqual(['listing']);
    expect(updateManyCalls()[0].data.price).toBe(0.99);
  });

  it('price: price 0 is skipped for eBay-listed items but allowed for non-eBay items', async () => {
    mockPrisma.item.findMany.mockResolvedValue([
      saleItem('plain', { price: 10 }),
      saleItem('listing', { price: 10, ebayListingId: 'L1' }),
    ]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain', 'listing'], operation: 'price', value: 0 }), res);
    expect(res.body.succeeded).toEqual(['plain']);
    expect(res.body.skipped).toEqual([{ itemId: 'listing', reason: FLOOR_REASON }]);
  });

  it('price: when every item is eBay-listed and below the floor nothing is written', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('listing', { price: 10, ebayListingId: 'L1' })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['listing'], operation: 'price', value: 0.5 }), res);
    expect(res.body.succeeded).toEqual([]);
    expect(res.body.skipped).toEqual([{ itemId: 'listing', reason: FLOOR_REASON }]);
    noWrites();
  });

  it('price dry run: reports the eBay-floor skips and leaves them out of affectedIds, and writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([
      saleItem('plain', { price: 10 }),
      saleItem('listing', { price: 10, ebayListingId: 'L1' }),
    ]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain', 'listing'], operation: 'price', value: 0.5, dryRun: true }), res);
    expect(res.body.affectedIds).toEqual(['plain']);
    expect(res.body.count).toBe(1);
    expect(res.body.newValues).toEqual({ plain: 0.5 });
    expect(res.body.skipped).toEqual([{ itemId: 'listing', reason: FLOOR_REASON }]);
    noWrites();
  });

  it('price_adjust: an eBay-listed item pushed below 0.99 is skipped, the others are adjusted', async () => {
    mockPrisma.item.findMany.mockResolvedValue([
      saleItem('plain', { price: 1 }), // 1 -> 0.5, not on eBay: allowed
      saleItem('listing', { price: 1, ebayListingId: 'L1' }), // 1 -> 0.5: below floor
      saleItem('offer', { price: 100, ebayOfferId: 'O1' }), // 100 -> 50: fine
    ]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain', 'listing', 'offer'], operation: 'price_adjust', value: -50 }), res);
    expect(res.statusCode).toBe(207);
    expect(res.body.succeeded).toEqual(['plain', 'offer']);
    expect(res.body.skipped).toEqual([{ itemId: 'listing', reason: FLOOR_REASON }]);
    const updates = updateCalls();
    expect(updates.map((u: any) => u.where.id).sort()).toEqual(['offer', 'plain']);
    expect(updates.find((u: any) => u.where.id === 'plain').data.price).toBe(0.5);
    const pending = updateManyCalls().filter((c: any) => c.data.ebaySyncState === 'PENDING');
    expect(pending).toHaveLength(1);
    expect(pending[0].where).toEqual({ id: { in: ['offer'] } });
  });

  it('price_adjust: an eBay-listed item landing exactly on 0.99 is allowed', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('listing', { price: 1.98, ebayListingId: 'L1' })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['listing'], operation: 'price_adjust', value: -50 }), res);
    expect(res.statusCode).toBe(200);
    expect(updateCalls()[0].data.price).toBe(0.99);
  });

  it('price_adjust dry run: reports the eBay-floor skips, excludes them from affectedIds and newValues, writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([
      saleItem('plain', { price: 1 }),
      saleItem('listing', { price: 1, ebayOfferId: 'O1' }),
    ]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain', 'listing'], operation: 'price_adjust', value: -50, dryRun: true }), res);
    expect(res.body.affectedIds).toEqual(['plain']);
    expect(res.body.newValues).toEqual({ plain: 0.5 });
    expect(res.body.oldValues).toEqual({ plain: 1 });
    expect(res.body.skipped).toEqual([{ itemId: 'listing', reason: FLOOR_REASON }]);
    noWrites();
  });

  it('price_adjust: a non-eBay item is unaffected by the floor', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('plain', { price: 1 })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain'], operation: 'price_adjust', value: -90 }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.skipped).toBeUndefined();
    expect(updateCalls()[0].data.price).toBe(0.1);
  });
});

describe('POST /bulk: ownership is default-deny', () => {
  it('rejects another organizer\'s item with 404 and writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([foreignSaleItem('x')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['x'], operation: 'price', value: 5 }), res);
    expect(res.statusCode).toBe(404);
    noWrites();
  });

  it('rejects the whole request when one of several items belongs to someone else', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('mine'), foreignSaleItem('theirs')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['mine', 'theirs'], operation: 'category', value: 'furniture' }), res);
    expect(res.statusCode).toBe(404);
    noWrites();
  });

  it('a non-organizer account is refused before any lookup', async () => {
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'price', value: 5 }, CALLER, ['SHOPPER']), res);
    expect(res.statusCode).toBe(403);
    expect(mockPrisma.item.findMany).not.toHaveBeenCalled();
    noWrites();
  });

  it('saleless inventory item owned by the caller succeeds (looked up by organizerId AND userId)', async () => {
    mockPrisma.item.findMany.mockResolvedValue([inventoryItem('inv', 'org-1')]);
    mockPrisma.organizer.findFirst.mockResolvedValue(organizerRow('org-1', CALLER));
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['inv'], operation: 'category', value: 'decor' }), res);
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizer.findFirst).toHaveBeenCalledTimes(1);
    expect(mockPrisma.organizer.findFirst.mock.calls[0][0].where).toEqual({ id: 'org-1', userId: CALLER });
    const calls = updateManyCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].where).toEqual({ id: { in: ['inv'] } });
    expect(calls[0].data).toEqual({ category: 'decor', lastEditedAt: expect.any(Date) });
  });

  it('saleless inventory item owned by someone else is denied with 404 and writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([inventoryItem('inv', 'org-9')]);
    mockPrisma.organizer.findFirst.mockResolvedValue(null); // no organizer with id org-9 AND userId = caller
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['inv'], operation: 'category', value: 'decor' }), res);
    expect(res.statusCode).toBe(404);
    expect(mockPrisma.organizer.findFirst.mock.calls[0][0].where).toEqual({ id: 'org-9', userId: CALLER });
    noWrites();
  });

  it('saleless item with no organizerId is denied', async () => {
    mockPrisma.item.findMany.mockResolvedValue([inventoryItem('orphan', null)]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['orphan'], operation: 'category', value: 'decor' }), res);
    expect(res.statusCode).toBe(404);
    expect(mockPrisma.organizer.findFirst).not.toHaveBeenCalled();
    noWrites();
  });

  it('a mixed request (own sale item plus a denied inventory item) writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('mine'), inventoryItem('inv', 'org-9')]);
    mockPrisma.organizer.findFirst.mockResolvedValue(null);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['mine', 'inv'], operation: 'price', value: 9 }), res);
    expect(res.statusCode).toBe(404);
    noWrites();
  });

  it('looks an inventory owner up once per distinct organizerId', async () => {
    mockPrisma.item.findMany.mockResolvedValue([inventoryItem('i1', 'org-1'), inventoryItem('i2', 'org-1'), inventoryItem('i3', 'org-1')]);
    mockPrisma.organizer.findFirst.mockResolvedValue(organizerRow('org-1', CALLER));
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['i1', 'i2', 'i3'], operation: 'isActive', value: true }), res);
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizer.findFirst).toHaveBeenCalledTimes(1);
    expect(updateManyCalls()[0].where).toEqual({ id: { in: ['i1', 'i2', 'i3'] } });
  });

  it('a database error during the ownership check is a 500 and never an implicit allow', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPrisma.item.findMany.mockResolvedValue([inventoryItem('inv', 'org-1')]);
    mockPrisma.organizer.findFirst.mockRejectedValue(new Error('db down'));
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['inv'], operation: 'category', value: 'decor' }), res);
    expect(res.statusCode).toBe(500);
    noWrites();
    errSpy.mockRestore();
  });

  it('saleless inventory price write carries the stamps and PENDING for an eBay-listed inventory item', async () => {
    mockPrisma.item.findMany.mockResolvedValue([inventoryItem('inv', 'org-1', { price: 10, ebayListingId: 'L9' })]);
    mockPrisma.organizer.findFirst.mockResolvedValue(organizerRow('org-1', CALLER));
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['inv'], operation: 'price', value: 15 }), res);
    expect(res.statusCode).toBe(200);
    const calls = updateManyCalls();
    expect(calls[0].data).toEqual({ price: 15, priceUpdatedAt: expect.any(Date), priceBeforeMarkdown: 15, markdownApplied: false, originalPrice: 15, lastEditedAt: expect.any(Date) });
    expect(calls[1].where).toEqual({ id: { in: ['inv'] } });
    expect(calls[1].data.ebaySyncState).toBe('PENDING');
  });
});

describe('POST /bulk: delete never hard-deletes a kit (2026-10-13)', () => {
  it('reports the kit as failed with a kit-removal reason and deletes only the ordinary item', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('plain'), saleItem('kit1', { listingType: 'KIT' })]);
    mockPrisma.item.deleteMany.mockResolvedValue({ count: 1 });
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['plain', 'kit1'], operation: 'delete' }), res);
    expect(res.statusCode).toBe(207);
    expect(res.body.succeeded).toEqual(['plain']);
    expect(res.body.failed).toEqual([{ itemId: 'kit1', reason: expect.stringContaining('kit') }]);
    expect(mockPrisma.item.deleteMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.item.deleteMany.mock.calls[0][0]).toEqual({ where: { id: { in: ['plain'] } } });
  });

  it('a delete of only kits is refused with 400 and nothing is deleted', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('kit1', { listingType: 'KIT' })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['kit1'], operation: 'delete' }), res);
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.item.deleteMany).not.toHaveBeenCalled();
  });
});

// Security fix 2026-11-04 (#110): bulk photo add only accepts FindA.Sale Cloudinary uploads.
const cld = (n: string) => `https://res.cloudinary.com/demo/image/upload/v1/findasale/${n}.jpg`;
const P_P1 = cld('p1');
const P_P2 = cld('p2');
const P_P = cld('p');
describe('POST /bulk/photos', () => {
  it('stamps lastEditedAt when photos are added', async () => {
    mockPrisma.item.findMany.mockResolvedValue([{ ...saleItem('a'), photoUrls: [P_P1] }]);
    const res = makeRes();
    await bulkPhotos(makeReq({ itemIds: ['a'], operation: 'add', photoUrls: [P_P2] }), res);
    expect(res.statusCode).toBe(200);
    const updates = updateCalls();
    expect(updates).toHaveLength(1);
    expect(updates[0].data).toEqual({ photoUrls: [P_P1, P_P2], lastEditedAt: expect.any(Date) });
  });

  it('counts the photos the item has when they are added, not when the request came in', async () => {
    mockPrisma.item.findMany.mockResolvedValue([{ ...saleItem('a'), photoUrls: [P_P1] }]);
    const now = ['n1', 'n2', 'n3', 'n4'];
    mockPrisma.item.findUnique.mockResolvedValueOnce({ photoUrls: now });
    const ok = makeRes();
    await bulkPhotos(makeReq({ itemIds: ['a'], operation: 'add', photoUrls: [P_P2] }), ok);
    expect(updateCalls().map((u: any) => u.data.photoUrls)).toEqual([[...now, P_P2]]);

    mockPrisma.item.findUnique.mockResolvedValueOnce({ photoUrls: [...now, 'n5'] });
    const full = makeRes();
    await bulkPhotos(makeReq({ itemIds: ['a'], operation: 'add', photoUrls: [P_P2] }), full);
    expect(full.statusCode).toBe(207);
    expect(full.body.skipped).toEqual([{ itemId: 'a', reason: 'would_exceed_photo_limit' }]);
    expect(updateCalls()).toHaveLength(1);
  });

  it('stamps lastEditedAt when photos are removed', async () => {
    mockPrisma.item.findMany.mockResolvedValue([{ ...saleItem('a'), photoUrls: [P_P1, P_P2] }]);
    const res = makeRes();
    await bulkPhotos(makeReq({ itemIds: ['a'], operation: 'remove', photoUrls: [P_P1] }), res);
    expect(res.statusCode).toBe(200);
    expect(updateCalls()[0].data).toEqual({ photoUrls: [P_P2], lastEditedAt: expect.any(Date) });
  });

  it('rejects another organizer\'s item with 404 and writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([{ ...foreignSaleItem('x'), photoUrls: [] }]);
    const res = makeRes();
    await bulkPhotos(makeReq({ itemIds: ['x'], operation: 'add', photoUrls: [P_P] }), res);
    expect(res.statusCode).toBe(404);
    noWrites();
  });

  it('saleless inventory item owned by the caller succeeds, owned by someone else is denied', async () => {
    mockPrisma.item.findMany.mockResolvedValue([{ ...inventoryItem('inv', 'org-1'), photoUrls: [] }]);
    mockPrisma.organizer.findFirst.mockResolvedValue(organizerRow('org-1', CALLER));
    const ok = makeRes();
    await bulkPhotos(makeReq({ itemIds: ['inv'], operation: 'add', photoUrls: [P_P] }), ok);
    expect(ok.statusCode).toBe(200);
    expect(updateCalls()).toHaveLength(1);

    jest.clearAllMocks();
    mockPrisma.item.update.mockResolvedValue({});
    mockPrisma.item.findMany.mockResolvedValue([{ ...inventoryItem('inv2', 'org-9'), photoUrls: [] }]);
    mockPrisma.organizer.findFirst.mockResolvedValue(null);
    const denied = makeRes();
    await bulkPhotos(makeReq({ itemIds: ['inv2'], operation: 'add', photoUrls: [P_P] }), denied);
    expect(denied.statusCode).toBe(404);
    noWrites();
  });

  it('#110: adding a photo URL that is not a FindA.Sale upload is refused with 400 and writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([{ ...saleItem('a'), photoUrls: [] }]);
    const res = makeRes();
    await bulkPhotos(makeReq({ itemIds: ['a'], operation: 'add', photoUrls: [P_P, 'https://evil.example.com/x.jpg'] }), res);
    expect(res.statusCode).toBe(400);
    noWrites();
  });
});


// ---------------------------------------------------------------------------------------------
// 2026-10-08: bulk 'draftStatus' (DRAFT | PENDING_REVIEW | PUBLISHED). PUBLISHED reuses the per-item publish path
// (publishItemForUser) instead of a bare updateMany. itemController is a jest.fn proxy in this file, so the shared
// publish function is a mock whose per-item result each test arranges.
describe('POST /bulk: draftStatus', () => {
  const publishMock = (): jest.Mock => require('../controllers/itemController').publishItemForUser;

  beforeEach(() => {
    publishMock().mockReset();
  });

  it('rejects a value outside DRAFT | PENDING_REVIEW | PUBLISHED with 400 (real and dry run)', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'AVAILABLE' }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('draftStatus value must be one of: DRAFT, PENDING_REVIEW, PUBLISHED');
    const dry = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'nope', dryRun: true }), dry);
    expect(dry.statusCode).toBe(400);
    noWrites();
    expect(publishMock()).not.toHaveBeenCalled();
  });

  it('the status operation is NOT widened: PUBLISHED is still rejected there', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a')]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'status', value: 'PUBLISHED' }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('status value must be one of: AVAILABLE, SOLD, RESERVED');
  });

  it('PENDING_REVIEW / DRAFT is a plain stamped updateMany with old and new values, no publish call', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'PUBLISHED' }), saleItem('b', { draftStatus: 'DRAFT' })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'draftStatus', value: 'PENDING_REVIEW' }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.operation).toBe('draftStatus');
    expect(res.body.succeeded).toEqual(['a', 'b']);
    expect(res.body.oldValues).toEqual({ a: 'PUBLISHED', b: 'DRAFT' });
    expect(res.body.newValues).toEqual({ a: 'PENDING_REVIEW', b: 'PENDING_REVIEW' });
    expect(updateManyCalls()).toHaveLength(1);
    expect(updateManyCalls()[0].data).toEqual({ draftStatus: 'PENDING_REVIEW', lastEditedAt: expect.any(Date) });
    expect(publishMock()).not.toHaveBeenCalled();
  });

  describe('withdraws live marketplace listings when unpublishing (2026-10-11)', () => {
    const ebayMock = (): jest.Mock => require('../controllers/ebayController').endEbayListingIfExists;
    const discogsMock = (): jest.Mock => require('../services/marketplace/discogsListingConnector').withdrawDiscogsListingIfExists;
    const reverbMock = (): jest.Mock => require('../services/marketplace/reverbConnector').withdrawReverbListingIfExists;
    const etsyMock = (): jest.Mock => require('../services/marketplace/etsyConnector').withdrawEtsyListingIfExists;

    beforeEach(() => {
      ebayMock().mockReset().mockResolvedValue(true);
      discogsMock().mockReset().mockResolvedValue(undefined);
      reverbMock().mockReset().mockResolvedValue('skipped');
      etsyMock().mockReset().mockResolvedValue('skipped');
      mockPrisma.marketplaceListingJob.findMany.mockReset().mockResolvedValue([]);
    });

    it('reports extensionRemovalsQueued for live extension-channel listings and writes no job rows', async () => {
      const d = (n: number) => new Date(2026, 9, n);
      mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'PUBLISHED' })]);
      mockPrisma.marketplaceListingJob.findMany.mockResolvedValue([
        { itemId: 'a', platform: 'VINTED', action: 'POST', status: 'POSTED', createdAt: d(1) },
        { itemId: 'a', platform: 'FACEBOOK', action: 'POST', status: 'POSTED', createdAt: d(1) },
        { itemId: 'a', platform: 'FACEBOOK', action: 'REMOVE', status: 'REMOVED', createdAt: d(2) }, // already removed: not live
        { itemId: 'a', platform: 'CRAIGSLIST', action: 'POST', status: 'POSTED', createdAt: d(1) },
        { itemId: 'a', platform: 'CRAIGSLIST', action: 'REMOVE', status: 'SKIPPED', createdAt: d(3) }, // failed removal attempt: still live
      ]);
      const res = makeRes();
      await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'DRAFT' }), res);
      expect(res.statusCode).toBe(200);
      expect(res.body.extensionRemovalsQueued).toBe(2);
      expect(updateManyCalls()).toHaveLength(1);
    });

    it('omits extensionRemovalsQueued when nothing is live on an extension channel', async () => {
      mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'PUBLISHED' })]);
      const res = makeRes();
      await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'DRAFT' }), res);
      expect(res.body.extensionRemovalsQueued).toBeUndefined();
    });

    it('PUBLISHED -> DRAFT withdraws on every API channel for the published item only, after the status write', async () => {
      mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'PUBLISHED' }), saleItem('b', { draftStatus: 'PENDING_REVIEW' })]);
      const res = makeRes();
      await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'draftStatus', value: 'DRAFT' }), res);
      expect(res.statusCode).toBe(200);
      expect(updateManyCalls()).toHaveLength(1);
      expect(ebayMock()).toHaveBeenCalledTimes(1);
      expect(ebayMock()).toHaveBeenCalledWith('a', 'delete');
      expect(discogsMock()).toHaveBeenCalledWith('a');
      expect(reverbMock()).toHaveBeenCalledWith('a');
      expect(etsyMock()).toHaveBeenCalledWith('a');
      expect(res.body.withdrawnListingsCount).toBe(1);
      expect(res.body.withdrawalWarnings).toBeUndefined();
    });

    it('does not withdraw when moving to PUBLISHED or when nothing was published', async () => {
      mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'DRAFT' })]);
      const res = makeRes();
      await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'PENDING_REVIEW' }), res);
      expect(res.statusCode).toBe(200);
      expect(ebayMock()).not.toHaveBeenCalled();
      expect(discogsMock()).not.toHaveBeenCalled();
      expect(res.body.withdrawalWarnings).toBeUndefined();
    });

    it('a channel failure or throw never fails the request or rolls back; it is reported in withdrawalWarnings', async () => {
      mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'PUBLISHED' })]);
      ebayMock().mockResolvedValue(false);
      discogsMock().mockRejectedValue(new Error('discogs down'));
      reverbMock().mockResolvedValue('failed');
      etsyMock().mockResolvedValue('withdrawn');
      const res = makeRes();
      await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'DRAFT' }), res);
      expect(res.statusCode).toBe(200);
      expect(res.body.succeeded).toEqual(['a']);
      expect(updateManyCalls()).toHaveLength(1);
      expect(res.body.withdrawnListingsCount).toBe(1);
      expect(res.body.withdrawalWarnings.map((w: any) => w.channel).sort()).toEqual(['Discogs', 'Reverb', 'eBay']);
    });

    it('a dry run withdraws nothing', async () => {
      mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'PUBLISHED' })]);
      await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'DRAFT', dryRun: true }), makeRes());
      expect(ebayMock()).not.toHaveBeenCalled();
    });
  });

  it('PUBLISHED goes through publishItemForUser per item and never a bare updateMany', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'PENDING_REVIEW' }), saleItem('b', { draftStatus: 'DRAFT' })]);
    publishMock().mockResolvedValue({ ok: true, item: {} });
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'draftStatus', value: 'PUBLISHED' }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.succeeded.sort()).toEqual(['a', 'b']);
    expect(res.body.failed).toEqual([]);
    expect(publishMock()).toHaveBeenCalledTimes(2);
    expect(publishMock().mock.calls.map((c: any[]) => c[1]).sort()).toEqual(['a', 'b']);
    expect(publishMock().mock.calls[0][0]).toMatchObject({ id: CALLER });
    expect(updateManyCalls()).toHaveLength(0);
  });

  it('a per-item publish failure lands in failed with its reason and the response is 207', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'DRAFT' }), saleItem('b', { draftStatus: 'DRAFT' })]);
    publishMock().mockImplementation(async (_u: unknown, id: string) =>
      id === 'b' ? { ok: false, status: 400, message: 'Add a price before publishing this card.', code: 'CARD_PRICE_REQUIRED' } : { ok: true, item: {} });
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'draftStatus', value: 'PUBLISHED' }), res);
    expect(res.statusCode).toBe(207);
    expect(res.body.succeeded).toEqual(['a']);
    expect(res.body.failed).toEqual([{ itemId: 'b', reason: 'Add a price before publishing this card.' }]);
    expect(res.body.operation).toBe('draftStatus');
  });

  it('a thrown error for one item is reported as a failure, not a 500', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'DRAFT' }), saleItem('b', { draftStatus: 'DRAFT' })]);
    publishMock().mockImplementation(async (_u: unknown, id: string) => {
      if (id === 'a') throw new Error('boom');
      return { ok: true, item: {} };
    });
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'draftStatus', value: 'PUBLISHED' }), res);
    expect(res.statusCode).toBe(207);
    expect(res.body.succeeded).toEqual(['b']);
    expect(res.body.failed).toHaveLength(1);
    expect(res.body.failed[0].itemId).toBe('a');
  });

  it('when every item fails validation nothing is published and the response is 400 with the reasons', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'DRAFT' })]);
    publishMock().mockResolvedValue({ ok: false, status: 400, message: 'Item not ready. Smart tagging still in progress.' });
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'PUBLISHED' }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body.succeeded).toEqual([]);
    expect(res.body.failed).toEqual([{ itemId: 'a', reason: 'Item not ready. Smart tagging still in progress.' }]);
    expect(updateManyCalls()).toHaveLength(0);
  });

  it('an already-published item is a no-op success and does not re-run the publish side effects', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'PUBLISHED' })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a'], operation: 'draftStatus', value: 'PUBLISHED' }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.succeeded).toEqual(['a']);
    expect(publishMock()).not.toHaveBeenCalled();
  });

  it('a one-element itemIds array works as the single-item publish', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('solo', { draftStatus: 'PENDING_REVIEW' })]);
    publishMock().mockResolvedValue({ ok: true, item: {} });
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['solo'], operation: 'draftStatus', value: 'PUBLISHED' }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.succeeded).toEqual(['solo']);
  });

  it('ownership: another organizer\'s item is a 404 and nothing is published or written', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('mine', { draftStatus: 'DRAFT' }), foreignSaleItem('theirs', { draftStatus: 'DRAFT' })]);
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['mine', 'theirs'], operation: 'draftStatus', value: 'PUBLISHED' }), res);
    expect(res.statusCode).toBe(404);
    expect(publishMock()).not.toHaveBeenCalled();
    noWrites();
  });

  it('dry run PUBLISHED validates through the shared path with dryRun set and writes nothing', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { draftStatus: 'DRAFT' }), saleItem('b', { draftStatus: 'DRAFT' })]);
    publishMock().mockImplementation(async (_u: unknown, id: string) =>
      id === 'b' ? { ok: false, status: 400, message: 'Add a price before publishing this card.' } : { ok: true, dryRun: true });
    const res = makeRes();
    await bulk(makeReq({ itemIds: ['a', 'b'], operation: 'draftStatus', value: 'PUBLISHED', dryRun: true }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.affectedIds).toEqual(['a']);
    expect(res.body.failed).toEqual([{ itemId: 'b', reason: 'Add a price before publishing this card.' }]);
    expect(publishMock().mock.calls.every((c: any[]) => c[3] && c[3].dryRun === true)).toBe(true);
    noWrites();
  });
});

describe('POST /items/:id/comps', () => {
  it('lets one account through 60 times an hour, and another account is not affected', async () => {
    const { handlers } = mockRoutes.find((r) => r.method === 'post' && r.path === '/:id/comps')!;
    expect(handlers).toHaveLength(3); // sign-in, limit, handler
    const call = async (userId: string) => {
      const res = Object.assign(makeRes(), { setHeader: () => undefined, send: () => undefined, on: () => undefined });
      let passed = false;
      await handlers[1]({ user: { id: userId }, ip: '192.0.2.1', headers: {}, app: { get: () => undefined } }, res, () => { passed = true; });
      return passed;
    };
    for (let n = 0; n < 60; n++) expect(await call('comps_1')).toBe(true);
    expect(await call('comps_1')).toBe(false);
    expect(await call('comps_2')).toBe(true);
  });
});

describe('marking items sold in bulk: where they sold', () => {
  beforeEach(() => {
    mockPrisma.itemSaleRecord = { create: jest.fn(async () => ({})) };
    mockPrisma.item.updateMany.mockResolvedValue({ count: 1 });
    for (const [module, fn] of [
      ['../controllers/ebayController', 'endEbayListingIfExists'],
      ['../services/shopifyService', 'markShopifyItemSold'],
      ['../services/marketplace/discogsListingConnector', 'withdrawDiscogsListingIfExists'],
      ['../services/marketplace/reverbConnector', 'withdrawReverbListingIfExists'],
      ['../services/facebookNudgeService', 'notifyFacebookExportedItemSold'],
    ]) jest.requireMock(module)[fn].mockResolvedValue(undefined);
  });
  afterEach(() => {
    delete mockPrisma.itemSaleRecord;
  });

  const bulk = async (body: Record<string, unknown>) => {
    const res = makeRes();
    await findHandler('post', '/bulk')(makeReq({ operation: 'status', value: 'SOLD', itemIds: ['a'], ...body }), res);
    return res;
  };

  it('saves the chosen marketplace, one record per item with its copies', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { stockTotal: 3, stockSold: 1, listingType: 'FIXED' })]);
    const res = await bulk({ soldChannel: 'FACEBOOK' });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.itemSaleRecord.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.itemSaleRecord.create.mock.calls[0][0].data).toMatchObject({ itemId: 'a', channel: 'FACEBOOK', quantity: 2, soldAtBasis: 'MARKED', soldPrice: null, source: 'MANUAL' });
  });

  it('nothing chosen is saved as not recorded, and an unknown marketplace is refused', async () => {
    mockPrisma.item.findMany.mockResolvedValue([saleItem('a', { stockTotal: 1, stockSold: 0, listingType: 'FIXED' })]);
    await bulk({});
    expect(mockPrisma.itemSaleRecord.create.mock.calls[0][0].data.channel).toBeNull();
    mockPrisma.item.updateMany.mockClear();
    expect((await bulk({ soldChannel: 'AMAZON' })).statusCode).toBe(400);
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });
});
