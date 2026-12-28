/** Recording a hub owner's share: only captured legs count, and a leg is claimed by one payout. */
const mockHub = jest.fn();
const mockLegs = jest.fn();
const mockPayoutCreate = jest.fn();
const mockClaim = jest.fn();
const mockPurchases = jest.fn();
jest.mock('../../lib/prisma', () => {
  const db: any = {
    saleHub: { findUnique: (...a: any[]) => mockHub(...a) },
    boothCartLeg: { findMany: (...a: any[]) => mockLegs(...a), updateMany: (...a: any[]) => mockClaim(...a) },
    purchase: { findMany: (...a: any[]) => mockPurchases(...a) },
    hubOwnerShareManualPayout: { create: (...a: any[]) => mockPayoutCreate(...a) },
  };
  db.$transaction = (fn: any) => fn(db);
  return { prisma: db };
});

import { recordHubOwnerShareManualPayout, listUnsettledHubOwnerShareLegs } from '../vendorBoothSettlementController';

const res = () => {
  const r: any = {};
  r.status = jest.fn((c: number) => { r.code = c; return r; });
  r.json = jest.fn((b: any) => { r.body = b; return r; });
  return r;
};
const req = () => ({ user: { id: 'admin1' }, params: { hubId: 'h1' }, body: { legIds: ['l1', 'l2'], method: 'CHECK' } }) as any;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockHub.mockResolvedValue({ id: 'h1', organizerId: 'o1' });
  mockLegs.mockResolvedValue([{ id: 'l1', hubOwnerShareAmount: 1.5 }, { id: 'l2', hubOwnerShareAmount: 2 }]);
  mockPayoutCreate.mockResolvedValue({ id: 'p1', amountCents: 350 });
});

it('looks at captured legs only, in both handlers', async () => {
  mockClaim.mockResolvedValue({ count: 2 });
  await recordHubOwnerShareManualPayout(req(), res());
  await listUnsettledHubOwnerShareLegs(req(), res());
  for (const call of mockLegs.mock.calls) expect(call[0].where.status).toBe('CAPTURED');
});

it('records once and answers 409 when a leg was claimed in the meantime', async () => {
  mockClaim.mockResolvedValueOnce({ count: 2 });
  const ok = res();
  await recordHubOwnerShareManualPayout(req(), ok);
  expect(ok.code).toBe(201);
  expect(mockClaim.mock.calls[0][0].where).toEqual({ id: { in: ['l1', 'l2'] }, hubOwnerShareManualPayoutId: null });
  mockClaim.mockResolvedValueOnce({ count: 1 });
  const late = res();
  await recordHubOwnerShareManualPayout(req(), late);
  expect(late.code).toBe(409);
});

it('a refund takes its part of the share: in full, in proportion, or not at all while it is still running', async () => {
  const leg = (id: string) => ({ id, hubOwnerShareAmount: 10, amountCents: 10000, squarePaymentId: `sq_${id}` });
  mockLegs.mockResolvedValue([leg('kept'), leg('part'), leg('full'), leg('legacy'), leg('running')]);
  mockPurchases.mockResolvedValue([
    { squarePaymentId: 'sq_part', status: 'PAID', amount: 60, refundedAmount: 25 },
    { squarePaymentId: 'sq_full', status: 'REFUNDED', amount: 40, refundedAmount: 40 },
    { squarePaymentId: 'sq_full', status: 'REFUNDED', amount: 60, refundedAmount: 60 },
    { squarePaymentId: 'sq_legacy', status: 'REFUNDED', amount: 100, refundedAmount: null },
    { squarePaymentId: 'sq_running', status: 'REFUNDING', amount: 100, refundedAmount: null },
  ]);
  const list = res();
  await listUnsettledHubOwnerShareLegs(req(), list);
  expect(list.body.legs.map((l: any) => [l.legId, l.hubOwnerShareCents])).toEqual([['kept', 1000], ['part', 750]]);
  expect(list.body.totalUnsettledCents).toBe(1750);

  const all = res();
  await recordHubOwnerShareManualPayout({ ...req(), body: { legIds: ['kept', 'part', 'full', 'legacy', 'running'], method: 'CHECK' } } as any, all);
  expect(all.code).toBe(400);
  expect(all.body.eligibleLegIds).toEqual(['kept', 'part']);

  mockLegs.mockResolvedValue([leg('kept'), leg('part')]);
  mockClaim.mockResolvedValue({ count: 2 });
  await recordHubOwnerShareManualPayout({ ...req(), body: { legIds: ['kept', 'part'], method: 'CHECK' } } as any, res());
  expect(mockPayoutCreate.mock.calls[0][0].data.amountCents).toBe(1750);
});
