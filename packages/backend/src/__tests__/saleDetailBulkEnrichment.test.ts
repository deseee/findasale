/** The bulk detail endpoint fills gaps on unclaimed scraped sales only, one sale at a time. */

const mockSale = { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), update: jest.fn() };
jest.mock('../lib/prisma', () => ({ prisma: { sale: mockSale } }));
jest.mock('../services/scraper/saleDetailEnrichment', () => ({ runEnrichmentBatch: jest.fn() }));

import { bulkUpsertEnrichedSales, getBatchOfUnenrichedSales } from '../controllers/internalSaleDetailEnrichmentController';

const empty = {
  description: null, photoUrls: [] as string[], address: '', city: '', state: '', zip: '',
  sourceName: 'EstateSalesNet', organizer: { isClaimed: false },
};
const incoming = { description: 'New text', photoUrls: ['https://img.example.com/new.jpg'], address: '1 Main St', city: 'Springfield' };
const response = () => {
  const res: any = { headersSent: false };
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const send = async (results: any[]) => {
  const res = response();
  await bulkUpsertEnrichedSales({ headers: { 'x-scraper-key': 'k' }, body: { results } } as any, res);
  return res;
};

beforeEach(() => {
  process.env.INTERNAL_SCRAPER_KEY = 'k';
  for (const f of Object.values(mockSale)) f.mockReset();
  mockSale.update.mockResolvedValue({});
});
afterAll(() => { delete process.env.INTERNAL_SCRAPER_KEY; });

it('fills every missing field on an unclaimed scraped sale', async () => {
  mockSale.findUnique.mockResolvedValue({ ...empty });
  const res = await send([{ id: 's1', ...incoming }]);
  expect(mockSale.update.mock.calls[0][0]).toEqual({ where: { id: 's1' }, data: { ...incoming, lat: null, lng: null } });
  expect(res.json.mock.calls[0][0]).toEqual({ updated: 1, addressFilled: 1, failed: 0 });
});

it('keeps the description, photos and address that are already there', async () => {
  mockSale.findUnique.mockResolvedValue({
    ...empty, description: 'Existing', photoUrls: ['https://img.example.com/old.jpg'], address: '2 Oak Ave', city: 'Shelbyville',
  });
  await send([{ id: 's1', ...incoming }]);
  expect(mockSale.update).not.toHaveBeenCalled();
});

it('does not replace photos with an empty list', async () => {
  mockSale.findUnique.mockResolvedValue({ ...empty });
  await send([{ id: 's1', photoUrls: [] }]);
  expect(mockSale.update).not.toHaveBeenCalled();
});

it.each([
  ['a claimed organizer', { organizer: { isClaimed: true } }],
  ['a sale that was not scraped', { sourceName: null }],
])('leaves %s alone', async (_label, over) => {
  mockSale.findUnique.mockResolvedValue({ ...empty, ...over });
  await send([{ id: 's1', ...incoming }]);
  expect(mockSale.update).not.toHaveBeenCalled();
});

it('goes on after a missing sale and after a failed update', async () => {
  mockSale.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ ...empty });
  mockSale.update.mockRejectedValueOnce(new Error('Record to update not found'));
  const res = await send([{ id: 'gone', ...incoming }, { id: 'fails', ...incoming }, { id: 'ok', ...incoming }]);
  expect(res.status.mock.calls[0][0]).toBe(200);
  expect(res.json.mock.calls[0][0]).toEqual({ updated: 1, addressFilled: 1, failed: 1 });
  expect(mockSale.update.mock.calls[1][0].where).toEqual({ id: 'ok' });
});

it('only lists unclaimed sales as work', async () => {
  mockSale.findMany.mockResolvedValue([]);
  mockSale.count.mockResolvedValue(0);
  await getBatchOfUnenrichedSales({ headers: { 'x-scraper-key': 'k' }, query: {} } as any, response());
  expect(mockSale.findMany.mock.calls[0][0].where.organizer).toEqual({ isClaimed: false });
  expect(mockSale.count.mock.calls[0][0].where.organizer).toEqual({ isClaimed: false });
});
