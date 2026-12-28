/** Recording a hub owner's share: only captured legs count, and a leg is claimed by one payout. */
const mockHub = jest.fn();
const mockLegs = jest.fn();
const mockPayoutCreate = jest.fn();
const mockClaim = jest.fn();
jest.mock('../../lib/prisma', () => {
  const db: any = {
    saleHub: { findUnique: (...a: any[]) => mockHub(...a) },
    boothCartLeg: { findMany: (...a: any[]) => mockLegs(...a), updateMany: (...a: any[]) => mockClaim(...a) },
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
