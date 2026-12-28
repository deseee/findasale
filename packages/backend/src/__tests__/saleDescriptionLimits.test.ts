/**
 * POST /api/sales/generate-description: how much of the request reaches the writing service. (Who may call it is checked in
 * crossTenantWriteScoping.test.ts, which registers the sales router.)
 */
export {};

const mockGenerate = jest.fn();
jest.mock('../services/cloudAIService', () =>
  new Proxy({ __esModule: true, isAnthropicAvailable: () => true, generateSaleDescription: (...a: unknown[]) => mockGenerate(...a) } as any, {
    get: (t: any, k: string) => (k in t ? t[k] : jest.fn()),
  })
);
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('@sentry/node', () => new Proxy({ __esModule: true }, { get: (t: any, k: string) => (k in t ? t[k] : jest.fn()) }));
jest.mock('../services/revalidationService', () => ({
  triggerSaleAndCityRevalidation: jest.fn(),
  triggerSaleTakedownRevalidation: jest.fn(),
  debouncedTriggerSaleAndCityRevalidation: jest.fn(),
  citySlugFromCityState: jest.fn(),
}));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn() }));

import { generateSaleDescriptionHandler } from '../controllers/saleController';

async function run(body: any) {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await generateSaleDescriptionHandler({ user: { id: 'u1' }, body } as any, res);
  return res;
}

beforeEach(() => {
  mockGenerate.mockReset().mockResolvedValue('A fine sale.');
});

it('passes an ordinary request through unchanged', async () => {
  const res = await run({ title: ' Maple Street Sale ', tags: ['tools', 'lamps'], city: 'Springfield', saleType: 'ESTATE', startDate: '2026-05-01' });
  expect(res).toMatchObject({ statusCode: 200, body: { description: 'A fine sale.' } });
  expect(mockGenerate.mock.calls[0][0]).toMatchObject({ title: 'Maple Street Sale', tags: ['tools', 'lamps'], city: 'Springfield', saleType: 'ESTATE', startDate: '2026-05-01' });
});

it('keeps at most 20 text tags of 50 characters and 100 characters of the city', async () => {
  const tags = [{ a: 1 }, 7, null, ...Array.from({ length: 40 }, () => 'x'.repeat(500))];
  await run({ title: 'Sale', tags, city: 'y'.repeat(5000), saleType: 'z'.repeat(5000) });
  const sent = mockGenerate.mock.calls[0][0];
  expect(sent.tags).toEqual(Array.from({ length: 20 }, () => 'x'.repeat(50)));
  expect(sent.city).toHaveLength(100);
  expect(sent.saleType).toHaveLength(50);
});

it('treats tags that are not a list as none', async () => {
  await run({ title: 'Sale', tags: 'x'.repeat(5000) });
  expect(mockGenerate.mock.calls[0][0].tags).toEqual([]);
});
