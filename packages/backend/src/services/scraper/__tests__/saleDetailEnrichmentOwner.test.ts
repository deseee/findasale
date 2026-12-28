/** Detail enrichment fills gaps on unclaimed directory sales only, and mirrors photos through the guarded fetch. */

const mockSale = { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() };
jest.mock('../../../lib/prisma', () => ({ prisma: { sale: mockSale } }));
const mockFetch = jest.fn();
jest.mock('../publicPageFetch', () => ({ fetchPublicUrl: (...a: any[]) => mockFetch(...a) }));
jest.mock('../rateLimiter', () => ({ defaultRateLimiter: { waitBeforeRequest: jest.fn(async () => undefined) } }));
jest.mock('../domainFetchState', () => ({ getBreakerDecision: jest.fn(async () => 'OK'), recordOutcome: jest.fn(async () => ({})) }));
jest.mock('../httpCache', () => ({ getCachedHeaders: jest.fn(async () => ({})), setCachedHeaders: jest.fn(), extractCacheHeaders: () => ({}) }));
jest.mock('../../../utils/imageMetadata', () => ({ prepareImageForPublicUpload: (b: Buffer) => ({ buffer: b, uploadOptions: {} }) }));
jest.mock('puppeteer-extra-plugin-stealth', () => ({ __esModule: true, default: () => ({}) }));
const mockLd = JSON.stringify({ '@type': 'SaleEvent', description: 'Scraped description of the sale, long enough.', image: ['https://img.example.com/1.jpg'] });
jest.mock('playwright-extra', () => ({
  chromium: {
    use: jest.fn(),
    launch: async () => ({
      close: async () => undefined,
      newPage: async () => ({
        setViewportSize: async () => undefined,
        context: () => ({ addInitScript: async () => undefined }),
        setExtraHTTPHeaders: async () => undefined,
        on: () => undefined,
        goto: async () => ({ status: () => 200 }),
        content: async () => `<script type="application/ld+json">${mockLd}</script>`,
        close: async () => undefined,
      }),
    }),
  },
}));
jest.mock('cloudinary', () => ({
  v2: {
    config: () => ({ cloud_name: 'x' }),
    uploader: { upload_stream: (_o: any, cb: any) => ({ end: () => cb(null, { secure_url: 'https://res.example.com/1.jpg' }) }) },
  },
}));

import { enrichSaleDetails, runEnrichmentBatch } from '../saleDetailEnrichment';

const URL_ = 'https://www.example.com/sale/1';
beforeEach(() => {
  for (const f of [mockSale.findMany, mockSale.findUnique, mockSale.update, mockFetch]) f.mockReset();
  mockSale.update.mockResolvedValue({ sourceUrlFetchAttempts: 1 });
  mockFetch.mockResolvedValue({ ok: true, status: 200, contentType: 'image/jpeg', body: Buffer.from('x') });
});

it('fills both fields on an unclaimed sale that has neither', async () => {
  mockSale.findUnique.mockResolvedValue({ description: null, photoUrls: [], organizer: { isClaimed: false } });
  expect(await enrichSaleDetails('s1', URL_)).toBe(true);
  expect(mockFetch.mock.calls[0][0]).toBe('https://img.example.com/1.jpg');
  expect(mockSale.update.mock.calls[0][0].data).toEqual({
    description: 'Scraped description of the sale, long enough.',
    photoUrls: ['https://res.example.com/1.jpg'],
  });
});

it('keeps photos that are already there and only fills the description', async () => {
  mockSale.findUnique.mockResolvedValue({ description: null, photoUrls: ['https://res.example.com/own.jpg'], organizer: { isClaimed: false } });
  await enrichSaleDetails('s1', URL_);
  expect(mockFetch).not.toHaveBeenCalled();
  expect(mockSale.update.mock.calls[0][0].data).toEqual({ description: 'Scraped description of the sale, long enough.' });
});

it("leaves a claimed organizer's sale alone", async () => {
  mockSale.findUnique.mockResolvedValue({ description: null, photoUrls: [], organizer: { isClaimed: true } });
  expect(await enrichSaleDetails('s1', URL_)).toBe(false);
  expect(mockSale.update).not.toHaveBeenCalled();
});

it('the batch only selects unclaimed sales', async () => {
  mockSale.findMany.mockResolvedValue([]);
  await runEnrichmentBatch({ limit: 5 });
  expect(mockSale.findMany.mock.calls[0][0].where.organizer).toEqual({ isClaimed: false });
});
