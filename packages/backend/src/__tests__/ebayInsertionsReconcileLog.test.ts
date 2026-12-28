/** The monthly insertion count is read from the seller's eBay billing history: the count is kept, the entries are not logged. */
const mockUpdate = jest.fn(async (_args: any) => ({}));
jest.mock('../lib/prisma', () => ({ prisma: { organizer: { update: (a: any) => mockUpdate(a) } } }));
jest.mock('../services/ebayHttp', () => ({ ebayProxyUrl: (p: string) => p, ebayProxyHeaders: () => ({}) }));

import { reconcileEbayInsertionsUsage } from '../lib/ebayInsertionsQuotaTracker';

it('counts insertion entries and logs types only', async () => {
  const lines: string[] = [];
  const spies = (['log', 'warn'] as const).map((m) => jest.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
  const entry = (type: string, title: string) => `<AccountEntry><AccountDetailsEntryType>${type}</AccountDetailsEntryType><Title>${title}</Title><NetDetailAmount>4.20</NetDetailAmount></AccountEntry>`;
  (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => `<R><Ack>Success</Ack>${entry('FeeInsertion', 'Private title')}${entry('FeeFinalValue', 'Other title')}</R>` }));
  const res = await reconcileEbayInsertionsUsage('org1', 'tok');
  spies.forEach((s) => s.mockRestore());
  expect(res).toEqual({ reconciled: true, count: 1 });
  expect(mockUpdate.mock.calls[0][0].data.ebayInsertionsThisMonth).toBe(1);
  const out = lines.join('\n');
  expect(out).toContain('FeeFinalValue');
  expect(out).not.toMatch(/Private title|Other title|4\.20/);
});
