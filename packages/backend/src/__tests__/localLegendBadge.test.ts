/**
 * Local Legend badge (services/badgeService): 3 sales visited in one ZIP code. A sale the shopper runs, or their team
 * runs, is not a visit: checking in there awards nothing and is not counted at the next sale either.
 */
const mockDb: any = {};
jest.mock('../lib/prisma', () => ({ prisma: mockDb }));

import { checkAndAwardLocalLegend } from '../services/badgeService';

const SALES: Record<string, { zip: string; organizerId: string }> = {
  own: { zip: '49079', organizerId: 'org_own' },
  team: { zip: '49079', organizerId: 'org_boss' },
  a: { zip: '49079', organizerId: 'org_a' },
  b: { zip: '49079', organizerId: 'org_a' },
  c: { zip: '49079', organizerId: 'org_c' },
  far: { zip: '49001', organizerId: 'org_c' },
};
let checkins: string[];
let awarded: any[];

beforeEach(() => {
  awarded = [];
  // u1 runs org_own and is on the team of org_boss
  mockDb.organizer = { findUnique: jest.fn(async () => ({ id: 'org_own' })) };
  mockDb.workspaceMember = { findMany: jest.fn(async () => [{ workspace: { ownerId: 'org_boss' } }]) };
  mockDb.sale = { findUnique: jest.fn(async ({ where }: any) => SALES[where.id] ?? null) };
  mockDb.saleCheckin = {
    count: jest.fn(async ({ where }: any) =>
      checkins.filter((id) => SALES[id].zip === where.sale.zip && !where.sale.organizerId.notIn.includes(SALES[id].organizerId)).length),
  };
  mockDb.badge = { upsert: jest.fn(async ({ where }: any) => ({ id: 'badge1', name: where.name })) };
  mockDb.userBadge = { findUnique: jest.fn(async () => null), create: jest.fn(async (args: any) => (awarded.push(args.data), args.data)) };
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

it('three visits in one ZIP code earn the badge', async () => {
  checkins = ['a', 'b', 'c'];
  expect(await checkAndAwardLocalLegend('u1', 'c')).toBe('LOCAL_LEGEND_49079');
  expect(awarded).toEqual([{ userId: 'u1', badgeId: 'badge1' }]);
});

it('check-ins at their own sale and at their team\'s sale are not counted', async () => {
  checkins = ['own', 'team', 'a', 'b', 'far'];
  expect(await checkAndAwardLocalLegend('u1', 'b')).toBeNull();
  expect(awarded).toEqual([]);
});

it.each(['own', 'team'])('checking in at %s awards nothing, even after three real visits', async (saleId) => {
  checkins = ['a', 'b', 'c', saleId];
  expect(await checkAndAwardLocalLegend('u1', saleId)).toBeNull();
  expect(awarded).toEqual([]);
});

it('when it is not known whose sale it is, nothing is awarded', async () => {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  checkins = ['a', 'b', 'c'];
  mockDb.organizer.findUnique.mockRejectedValue(new Error('down'));
  expect(await checkAndAwardLocalLegend('u1', 'c')).toBeNull();
  expect(awarded).toEqual([]);
  expect(quiet).toHaveBeenCalled();
});
