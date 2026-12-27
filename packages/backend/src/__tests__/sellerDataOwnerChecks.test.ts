/**
 * Seller-only numbers are for the sale's own organizer, their team and admin: link-click stats, the markdown floor, the
 * early-buyer count and item valuations. Another organizer is refused before any of them is read.
 */
const mockPrisma: any = {
  sale: { findUnique: jest.fn() },
  item: { findUnique: jest.fn() },
  organizer: { findUnique: jest.fn() },
  workspaceMember: { findFirst: jest.fn() },
};
const mockClickStats = jest.fn();
const mockOgCount = jest.fn();
const mockGetValuation = jest.fn();
const mockGenerateValuation = jest.fn();
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../index', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../services/linkClickService', () => ({ recordClick: jest.fn(), getClickStats: (...a: any[]) => mockClickStats(...a) }));
jest.mock('../services/valuationService', () => ({
  getValuation: (...a: any[]) => mockGetValuation(...a),
  generateValuation: (...a: any[]) => mockGenerateValuation(...a),
}));
jest.mock('../services/badgeService', () => ({ getSaleOgBuyerCount: (...a: any[]) => mockOgCount(...a) }));
jest.mock('../services/revalidationService', () => ({
  triggerSaleAndCityRevalidation: jest.fn(() => Promise.resolve()),
  triggerSaleTakedownRevalidation: jest.fn(() => Promise.resolve()),
  debouncedTriggerSaleAndCityRevalidation: jest.fn(),
  citySlugFromCityState: jest.fn(() => null),
}));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(() => Promise.resolve()) }));
jest.mock('@sentry/node', () => new Proxy({ __esModule: true }, { get: (t: any, k: string) => (k in t ? t[k] : jest.fn()) }));

const mockHandlers = () =>
  new Proxy({ __esModule: true } as any, {
    get: (obj, prop) => {
      if (typeof prop === 'symbol') return undefined;
      if (!(prop in obj)) obj[prop] = jest.fn();
      return obj[prop];
    },
  });
jest.mock('../middleware/auth', () => ({
  __esModule: true, authenticate: jest.fn(), optionalAuthenticate: jest.fn(), lenientOptionalAuthenticate: jest.fn(), requireOrganizer: jest.fn(),
}));
jest.mock('../controllers/arrivalController', () => mockHandlers());
jest.mock('../controllers/ebayController', () => mockHandlers());
jest.mock('../controllers/exportController', () => mockHandlers());
jest.mock('../controllers/heatmapController', () => mockHandlers());
jest.mock('../controllers/labelController', () => mockHandlers());
jest.mock('../controllers/marketingKitController', () => mockHandlers());
jest.mock('../controllers/returnToInventoryController', () => mockHandlers());
jest.mock('../controllers/rsvpController', () => mockHandlers());
jest.mock('../controllers/saleStatusController', () => mockHandlers());
jest.mock('../controllers/squarePaymentController', () => mockHandlers());
jest.mock('../middleware/requireTier', () => ({ __esModule: true, requireTier: () => jest.fn() }));
jest.mock('../middleware/trackScanLimiter', () => mockHandlers());
jest.mock('../services/geocodingService', () => mockHandlers());
jest.mock('../routes/photoOps', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../routes/ripples', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../routes/treasureHuntQR', () => ({ __esModule: true, default: jest.fn() }));

import { getStatsHandler } from '../controllers/linkClickController';
import { getMarkdownConfig } from '../controllers/saleController';
import { generateItemValuation, getItemValuation } from '../controllers/valuationController';
import salesRouter from '../routes/sales';

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: unknown) => { res.body = b; return res; });
  return res;
};
const OWNER = { id: 'owner', role: 'ORGANIZER', roles: ['ORGANIZER'], organizerProfile: { id: 'org1' } };
const TEAM = { id: 'team', role: 'USER', roles: ['USER'] };
const ADMIN = { id: 'admin', role: 'ADMIN', roles: ['ADMIN'] };
const RIVAL = { id: 'rival', role: 'ORGANIZER', roles: ['ORGANIZER'], organizerProfile: { id: 'org2' } };

const ogBuyerCount = (() => {
  const layer = (salesRouter as any).stack.find((l: any) => l.route?.path === '/:saleId/og-buyer-count');
  return layer.route.stack[layer.route.stack.length - 1].handle as (req: any, res: any) => Promise<unknown>;
})();

const ENDPOINTS: Array<[string, (req: any, res: any) => Promise<unknown>, jest.Mock | null, number]> = [
  ['link-click stats', getStatsHandler, mockClickStats, 403],
  ['markdown config', getMarkdownConfig, null, 403],
  ['early-buyer count', ogBuyerCount, mockOgCount, 403],
  ['valuation', getItemValuation, mockGetValuation, 404],
  ['valuation generate', generateItemValuation, mockGenerateValuation, 404],
];

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.sale.findUnique.mockResolvedValue({ id: 's1', organizerId: 'org1', markdownEnabled: true, markdownFloor: 5 });
  mockPrisma.item.findUnique.mockResolvedValue({ id: 'i1', organizerId: 'org1', sale: { organizerId: 'org1' } });
  mockPrisma.organizer.findUnique.mockResolvedValue(null);
  mockPrisma.workspaceMember.findFirst.mockImplementation(async ({ where }: any) =>
    where.workspace.ownerId === 'org1' && where.OR.some((c: any) => c.userId === 'team') ? { id: 'wm1' } : null);
  mockClickStats.mockResolvedValue({ total: 4 });
  mockOgCount.mockResolvedValue(7);
  mockGetValuation.mockResolvedValue({ status: 'READY', data: { median: 12 } });
  mockGenerateValuation.mockResolvedValue({ median: 12 });
});

const call = async (handler: (req: any, res: any) => Promise<unknown>, user: any) => {
  const res = makeRes();
  await handler({ params: { id: 's1', saleId: 's1', itemId: 'i1' }, query: {}, user }, res);
  return res;
};

describe.each(ENDPOINTS)('%s', (_name, handler, reader, refusal) => {
  it('answers the owner, their team and admin', async () => {
    for (const user of [OWNER, TEAM, ADMIN]) expect((await call(handler, user)).statusCode).toBeLessThan(300);
  });

  it('refuses another organizer without reading the numbers', async () => {
    const res = await call(handler, RIVAL);
    expect(res.statusCode).toBe(refusal);
    expect(JSON.stringify(res.body)).not.toContain('markdownFloor');
    if (reader) expect(reader).not.toHaveBeenCalled();
  });

  it('answers 404 when the sale or item does not exist', async () => {
    mockPrisma.sale.findUnique.mockResolvedValue(null);
    mockPrisma.item.findUnique.mockResolvedValue(null);
    expect((await call(handler, OWNER)).statusCode).toBe(404);
  });
});

it('the markdown config answer keeps its shape', async () => {
  expect((await call(getMarkdownConfig, OWNER)).body).toEqual({ id: 's1', markdownEnabled: true, markdownFloor: 5 });
});

it('an inventory item without a sale belongs to its own organizer', async () => {
  mockPrisma.item.findUnique.mockResolvedValue({ id: 'i1', organizerId: 'org1', sale: null });
  expect((await call(getItemValuation, OWNER)).statusCode).toBe(200);
  expect((await call(getItemValuation, RIVAL)).statusCode).toBe(404);
});
