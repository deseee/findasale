/**
 * Which Sale columns the public may see (2026-12-27). Every column in schema.prisma must be in exactly one list, so a new
 * one can't reach the public sale answers by default. Also runs the three public endpoints on a sale with every
 * internal column filled in.
 */
import fs from 'fs';
import path from 'path';

var mockPrisma: any;
jest.mock('../lib/prisma', () => {
  mockPrisma = {
    organizer: { findUnique: jest.fn().mockResolvedValue(null) },
    sale: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn().mockResolvedValue(1) },
    item: { groupBy: jest.fn().mockResolvedValue([]) },
    boostPurchase: { findMany: jest.fn().mockResolvedValue([]) },
    review: { aggregate: jest.fn().mockResolvedValue({ _avg: { rating: null }, _count: 0 }) },
    workspaceMember: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  return { prisma: mockPrisma };
});
jest.mock('@sentry/node', () => new Proxy({ __esModule: true }, { get: (t: any, k: string) => (k in t ? t[k] : jest.fn()) }));
jest.mock('../services/revalidationService', () => ({
  triggerSaleAndCityRevalidation: jest.fn(() => Promise.resolve()),
  triggerSaleTakedownRevalidation: jest.fn(() => Promise.resolve()),
  debouncedTriggerSaleAndCityRevalidation: jest.fn(),
  citySlugFromCityState: jest.fn(() => null),
}));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(() => Promise.resolve()) }));

import { getSale, listSales, searchSales } from '../controllers/saleController';
import { INTERNAL_SALE_FIELDS, stripInternalSaleFields } from '../lib/publicSaleGate';

// Shown on the sale page, needed to list, map or check out, or harmless. Location fields have their own gate
// (lib/saleLocationPrivacy.ts), and scrapedMetadata is reduced to its public part.
const PUBLIC_SALE_FIELDS = [
  'id', 'title', 'description', 'startDate', 'endDate', 'address', 'city', 'state', 'zip', 'lat', 'lng', 'neighborhood',
  'photoUrls', 'tags', 'status', 'isAuctionSale', 'saleType', 'isOnlineOnly', 'saleSubtype', 'isCharitySale',
  'entranceLat', 'entranceLng', 'entranceNote', 'notes', 'holdDurationHours', 'returnWindowHours', 'organizerId',
  'treasureHuntEnabled', 'treasureHuntCompletionBadge', 'purchaseModel', 'alaCarte', 'deletedAt', 'markdownEnabled',
  'holdsEnabled', 'prelaunchAt', 'publishedAt', 'isPinned', 'attendanceCount', 'buyersPremiumPct', 'isInventoryContainer',
  'isOngoing', 'locationId', 'vendorBoothId', 'sourceUrl', 'sourceName', 'scrapedMetadata', 'coversFee', 'safetyNotes',
  'dormBuilding', 'moveOutDate', 'crewInvasionEnabled', 'createdAt', 'updatedAt',
];

const SCALARS = new Set(['String', 'Int', 'Float', 'Boolean', 'DateTime', 'Decimal', 'Json', 'BigInt', 'Bytes']);
function saleColumns(): string[] {
  const schema = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'database', 'prisma', 'schema.prisma'), 'utf8');
  const enums = new Set([...schema.matchAll(/^enum (\w+)/gm)].map((m) => m[1]));
  const model = schema.match(/^model Sale \{([\s\S]*?)^\}/m)![1];
  return [...model.matchAll(/^ {2}(\w+)\s+(\w+)(?:\[\])?\??(?=\s|$)/gm)].filter((m) => SCALARS.has(m[2]) || enums.has(m[2])).map((m) => m[1]);
}

const res = () => {
  const r: any = { statusCode: 200, body: undefined, setHeader: jest.fn() };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  return r;
};

function sale(): any {
  const now = Date.now();
  return {
    ...Object.fromEntries(INTERNAL_SALE_FIELDS.map((f) => [f, `internal-${f}`])),
    id: 's1', title: 'Maple Street Sale', description: 'Lamps', status: 'PUBLISHED', deletedAt: null, publishedAt: null,
    organizerId: 'org1', address: '1 Example St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: 42.96, lng: -85.67,
    entranceLat: null, entranceLng: null, entranceNote: null, notes: null, photoUrls: [], tags: [], safetyNotes: 'Steep stairs',
    startDate: new Date(now - 3600_000), endDate: new Date(now + 86_400_000), updatedAt: new Date(now), items: [], trails: [], _count: { favorites: 0 },
    organizer: { id: 'org1', userId: 'owner', businessName: 'Maple Co', timezone: 'America/Detroit', user: { userBadges: [] } },
  };
}

beforeEach(() => {
  mockPrisma.sale.findUnique.mockResolvedValue(sale());
  mockPrisma.sale.findMany.mockResolvedValue([sale()]);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const leaked = (body: any) => INTERNAL_SALE_FIELDS.filter((f) => f in body);

describe('public Sale fields', () => {
  it('every Sale column is decided on, once', () => {
    const columns = saleColumns();
    expect(columns.length).toBeGreaterThan(60);
    const internal = INTERNAL_SALE_FIELDS as readonly string[];
    expect(columns.filter((c) => !internal.includes(c) && !PUBLIC_SALE_FIELDS.includes(c))).toEqual([]);
    expect(columns.filter((c) => internal.includes(c) && PUBLIC_SALE_FIELDS.includes(c))).toEqual([]);
    expect([...internal, ...PUBLIC_SALE_FIELDS].filter((f) => !columns.includes(f))).toEqual([]);
  });

  it('stripping leaves the original alone', () => {
    const original = sale();
    expect(leaked(stripInternalSaleFields(original))).toEqual([]);
    expect(leaked(original)).toHaveLength(INTERNAL_SALE_FIELDS.length);
  });

  it('GET /sales/:id: none for a visitor or another account, all for the owner and an admin', async () => {
    for (const [user, count] of [
      [undefined, 0], [{ id: 'someone', role: 'ORGANIZER' }, 0],
      [{ id: 'owner', role: 'ORGANIZER' }, INTERNAL_SALE_FIELDS.length], [{ id: 'boss', role: 'ADMIN' }, INTERNAL_SALE_FIELDS.length],
    ] as Array<[any, number]>) {
      const r = res();
      await getSale({ params: { id: 's1' }, headers: {}, user } as any, r);
      expect(r.statusCode).toBe(200);
      expect(leaked(r.body)).toHaveLength(count);
      expect(r.body.safetyNotes).toBe('Steep stairs');
    }
  });

  it('GET /sales and GET /sales/search: none', async () => {
    const list = res();
    await listSales({ query: {}, headers: {} } as any, list);
    expect(list.statusCode).toBe(200);
    expect(list.body.sales).toHaveLength(1);
    expect(leaked(list.body.sales[0])).toEqual([]);

    const found = res();
    await searchSales({ query: { q: 'maple' }, headers: {} } as any, found);
    expect(found.statusCode).toBe(200);
    expect(found.body).toHaveLength(1);
    expect(leaked(found.body[0])).toEqual([]);
  });
});
