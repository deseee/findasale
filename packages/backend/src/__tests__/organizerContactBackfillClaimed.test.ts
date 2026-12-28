/** Contact backfill fills unclaimed directory listings and leaves claimed organizers alone. */

jest.mock('@prisma/client', () => ({
  Prisma: { sql: (s: TemplateStringsArray) => s.join('?'), empty: '' },
}));
const mockQuery = jest.fn();
const mockOrganizer = { findMany: jest.fn(), update: jest.fn() };
jest.mock('../lib/prisma', () => ({ prisma: { $queryRaw: (...a: any[]) => mockQuery(...a), organizer: mockOrganizer } }));

import { runOrganizerContactBackfill } from '../controllers/internalOrganizerContactBackfillController';

const row = (id: string, isClaimed: boolean) => ({
  id, isClaimed, businessName: 'Example Estate Sales', address: 'Springfield', phone: null, website: null, contactEmail: null,
  sales: [{ address: '1 Main St', city: 'Springfield', state: 'MI', zip: '49000', scrapedMetadata: { phone: '555-0100' } }],
});

it('updates only the unclaimed organizer', async () => {
  const rows = [row('claimed', true), row('open', false)];
  mockQuery.mockResolvedValue(rows.map(({ id }) => ({ id })));
  mockOrganizer.findMany.mockImplementation(async ({ where }: any) =>
    rows.filter((r) => where.id.in.includes(r.id) && (where.isClaimed === undefined || r.isClaimed === where.isClaimed))
  );
  mockOrganizer.update.mockResolvedValue({});
  const res: any = { json: jest.fn(), status: jest.fn(() => res) };
  await runOrganizerContactBackfill({ query: {} } as any, res);

  expect(String(mockQuery.mock.calls[0][0])).toContain('o."isClaimed" = false');
  expect(mockOrganizer.update.mock.calls.map((c: any[]) => c[0].where.id)).toEqual(['open']);
  expect(mockOrganizer.update.mock.calls[0][0].data.phone).toBe('555-0100');
});
