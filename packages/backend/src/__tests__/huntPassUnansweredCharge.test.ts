/** Hunt Pass sign-up when Square never answers: the pass stays off and the next try repeats the same charge. */
const mockCharge = jest.fn();
const mockCard = jest.fn();
let rows: any[] = [];
let active = false;
jest.mock('../middleware/auth', () => ({ authenticate: (_q: any, _s: any, n: any) => n() }));
jest.mock('../middleware/rateLimiter', () => ({ paymentLimiter: (_q: any, _s: any, n: any) => n() }));
jest.mock('../services/streakService', () => ({ recordVisit: jest.fn(), getStreak: jest.fn() }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn() }));
jest.mock('../services/squareBillingService', () => ({
  HUNT_PASS_PRICE_CENTS: 499,
  BILLING_INTERVAL_DAYS: 30,
  createPlatformBillingCard: (...a: any[]) => mockCard(...a),
  chargeStoredCard: (...a: any[]) => mockCharge(...a),
  unconfirmedBillingMessage: (notDone: string) => `We do not know yet if your card was charged. ${notDone}`,
}));
jest.mock('../lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: async () => ({ explorerRank: 'SCOUT' }),
      updateMany: async () => { if (active) return { count: 0 }; active = true; return { count: 1 }; },
      update: async ({ data }: any) => { if (data.huntPassActive === false) active = false; return {}; },
    },
    organizerBillingCharge: {
      create: async ({ data }: any) => { rows.push({ id: `r${rows.length + 1}`, ...data }); return {}; },
      findFirst: async () => rows.find((r) => r.status === 'PENDING') ?? null,
      updateMany: async ({ where, data }: any) => { Object.assign(rows.find((r) => r.id === where.id), data); return { count: 1 }; },
    },
  },
}));

import router from '../routes/streaks';

const handler = (router as any).stack.find((l: any) => l.route?.path === '/subscribe-huntpass').route.stack.slice(-1)[0].handle;
const signUp = async (sourceId: string) => {
  const res: any = { code: 200, status(c: number) { this.code = c; return this; }, json(b: any) { this.body = b; return this; } };
  await handler({ user: { id: 'u1' }, body: { sourceId } }, res);
  return res;
};

beforeEach(() => {
  rows = []; active = false;
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockCard.mockImplementation(async ({ sourceId }: any) => ({ customerId: 'c', cardId: `card-${sourceId}` }));
});

it('is not reported as a decline, and a retry with another card repeats the first charge', async () => {
  mockCharge.mockResolvedValue({ ok: false, message: 'x', unanswered: true });
  const first = await signUp('a');
  expect(first.code).toBe(502);
  expect(first.body.code).toBe('PAYMENT_UNCONFIRMED');
  expect(active).toBe(false);
  await signUp('b');
  expect(rows).toHaveLength(1);

  mockCharge.mockResolvedValue({ ok: true, paymentId: 'pay1', status: 'COMPLETED' });
  expect((await signUp('c')).body.huntPassActive).toBe(true);
  expect(mockCharge.mock.calls[1][0]).toEqual(mockCharge.mock.calls[0][0]);
  expect(mockCharge.mock.calls[2][0]).toEqual(mockCharge.mock.calls[0][0]);
  expect(rows[0]).toMatchObject({ status: 'COMPLETED', squarePaymentId: 'pay1' });
});

it('a decline is still a decline, and leaves no row', async () => {
  mockCharge.mockResolvedValue({ ok: false, message: 'Card declined' });
  const res = await signUp('a');
  expect(res.code).toBe(400);
  expect(res.body.message).toContain('declined');
  expect(rows).toHaveLength(0);
});
