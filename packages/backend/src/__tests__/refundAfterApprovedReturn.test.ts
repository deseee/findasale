/**
 * Refunds and the 30-day limit, on real rows in the test Postgres (2026-12-30). A return can be asked for on the last day of its
 * window and approved after that, so the seller's own refund of it stays possible for 30 days after the approval, card and cash
 * alike. Every other refund keeps the limit and every other check, and the refusal says what to do instead.
 */
const mockRefundPayment = jest.fn();
jest.mock('square', () => ({
  ...jest.requireActual('square'),
  SquareClient: jest.fn().mockImplementation(() => ({ refunds: { refundPayment: mockRefundPayment } })),
}));
jest.mock('../services/squarePaymentService', () => ({ ...jest.requireActual('../services/squarePaymentService'), resolveOrganizerSquareAccessToken: jest.fn(async () => 'token') }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn(async () => ({ sent: true })) } } }));
jest.mock('../services/inventoryStockSync', () => ({ syncItemStock: jest.fn(async () => ({ outcomes: [] })) }));
jest.mock('@sentry/node', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

import { prisma } from '../lib/prisma';
import { createRefund } from '../controllers/refundController';
import { getEarningsBreakdown } from '../controllers/payoutController';
import { getOrganizerReturns, resolveReturnHandler } from '../controllers/returnController';
import { executeVerifiedRefund } from '../services/refundService';
import { executeVerifiedSquareRefund } from '../services/squareRefundService';

const RUN = `lateref-${Date.now()}`;
const [OWNER, OTHER_OWNER, ADMIN, SHOPPER, ORG, OTHER_ORG, STORE, SALE] = ['owner', 'owner2', 'admin', 'shopper', 'org', 'org2', 'store', 'sale'].map((n) => `${RUN}-${n}`);
const DAY = 24 * 3600 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
let n = 0;

const call = async (handler: any, userId: string, req: Record<string, unknown> = {}) => {
  const roles = userId === ADMIN ? ['USER', 'ADMIN'] : ['USER', 'ORGANIZER'];
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = JSON.parse(JSON.stringify(b)); return this; } };
  await handler({ user: { id: userId, role: 'USER', roles }, params: {}, query: {}, body: {}, ...req }, res);
  return res as { statusCode: number; body: any };
};
const refund = (purchaseId: string, userId = OWNER, body: object = {}) => call(createRefund, userId, { params: { purchaseId }, body });

/** Sold `days` ago; a return asked for and answered so many days ago. */
async function sold(processor: 'SQUARE' | 'CASH', days: number, request?: { asked: number; answered?: number; status?: string }, over: Record<string, unknown> = {}) {
  const id = `${RUN}-p${++n}`;
  await prisma.item.create({ data: { id: `${id}-item`, title: 'Brass lamp', price: 20, saleId: STORE, organizerId: ORG, embedding: [], status: 'SOLD', stockTotal: 1, stockSold: 1 } as any });
  await prisma.purchase.create({
    data: {
      id, amount: 20, status: 'PAID', userId: SHOPPER, itemId: `${id}-item`, saleId: STORE, createdAt: ago(days), processor, platformFeeAmount: 1.6,
      ...(processor === 'SQUARE' ? { squarePaymentId: `${id}-pay` } : { stripePaymentIntentId: `cash_${id}` }), ...over,
    } as any,
  });
  if (request) {
    await prisma.returnRequest.create({
      data: { purchaseId: id, reason: 'It wobbles', status: request.status ?? 'APPROVED', requestedAt: ago(request.asked), resolvedAt: request.answered === undefined ? null : ago(request.answered) } as any,
    });
  }
  return id;
}
const statusOf = async (id: string) => (await prisma.purchase.findUnique({ where: { id } }))!.status;

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const id of [OWNER, OTHER_OWNER, ADMIN, SHOPPER]) {
    await prisma.user.create({ data: { id, email: `${id}@gmail.com`, name: 'Someone', role: 'USER', roles: ['USER'] } as any });
  }
  await prisma.organizer.create({ data: { id: ORG, userId: OWNER, businessName: 'Oak Street Estates', address: '1 Main St' } });
  await prisma.organizer.create({ data: { id: OTHER_ORG, userId: OTHER_OWNER, businessName: 'Other', address: '2 Main St' } });
  const at = { address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', lat: 42.2, lng: -85.9, organizerId: ORG, status: 'PUBLISHED', startDate: ago(500) };
  await prisma.sale.create({ data: { ...at, id: STORE, title: 'Oak Street store', isOngoing: true, endDate: new Date(Date.now() + 900 * DAY) } as any });
  await prisma.sale.create({ data: { ...at, id: SALE, title: 'Oak Street sale', endDate: ago(38) } as any });
});
beforeEach(async () => {
  mockRefundPayment.mockReset().mockResolvedValue({ refund: { id: 'rf_1', status: 'PENDING' } });
  await prisma.organizer.update({ where: { id: ORG }, data: { cashFeeBalance: 5 } });
});
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 50)); // the notices go out after the answer
  await prisma.purchase.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.item.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.notification.deleteMany({ where: { userId: { startsWith: RUN } } });
});
afterAll(async () => {
  await prisma.sale.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.organizer.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.$disconnect();
});

describe.each(['SQUARE', 'CASH'] as const)('%s', (processor) => {
  it('a return asked for on day 29 and approved on day 35 can be refunded, and all of the refund happens', async () => {
    const id = await sold(processor, 40, { asked: 11, answered: 5 });
    const res = await refund(id);
    expect(res).toMatchObject({ statusCode: 200, body: { refundAmount: 20, isFullRefund: true } });
    expect(await prisma.purchase.findUnique({ where: { id } })).toMatchObject({ status: 'REFUNDED', refundedAmount: 20, refundInitiatedBy: 'organizer' });
    expect(await prisma.item.findUnique({ where: { id: `${id}-item` } })).toMatchObject({ status: 'AVAILABLE', stockSold: 0 });
    expect(mockRefundPayment).toHaveBeenCalledTimes(processor === 'SQUARE' ? 1 : 0);
    const { cashFeeBalance } = (await prisma.organizer.findUnique({ where: { id: ORG } }))!;
    expect(cashFeeBalance).toBeCloseTo(processor === 'SQUARE' ? 5 : 3.4, 5); // the fee of a cash sale is owed no longer; Square gives its own back
    expect((await refund(id)).statusCode).toBe(400);
    expect(mockRefundPayment.mock.calls.length).toBeLessThan(2);
  });

  it.each<[string, Parameters<typeof sold>[2] | undefined, Record<string, unknown>]>([
    ['no request', undefined, {}],
    ['a declined one', { asked: 11, answered: 5, status: 'DENIED' }, {}],
    ['one asked for after the window, as could be done until December 2026', { asked: 9, answered: 5 }, {}],
    ['one asked for after the end of a dated sale', { asked: 11, answered: 5 }, { saleId: SALE }],
  ])('40 days after the purchase with %s: no', async (_name, request, over) => {
    const id = await sold(processor, 40, request, over);
    const res = await refund(id);
    expect(res).toMatchObject({ statusCode: 400, body: { purchaseAgeDays: 40 } });
    expect(res.body.message).toMatch(/^Refunds can only be issued here within 30 days of purchase, or within 30 days after the seller approves a return/);
    expect(res.body.message).toMatch(processor === 'SQUARE' ? /Refund it in your Square Dashboard instead\.$/ : /Give the buyer the money back directly instead\.$/);
    expect(await statusOf(id)).toBe('PAID');
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  it('with a request in time that still waits: no, but approving it is said to make it possible, and does', async () => {
    const id = await sold(processor, 40, { asked: 11, status: 'PENDING' });
    const res = await refund(id);
    expect(res).toMatchObject({ statusCode: 400, body: { purchaseAgeDays: 40, message: 'This purchase is more than 30 days old, but the buyer asked to return it in time. Approve that request on your Orders page first, then you can refund it here.' } });
    expect((await refund(id, ADMIN)).body.message).toMatch(/^An admin can only refund a purchase within 30 days of it.* the seller can refund it after approving that request on their Orders page\.$/);
    expect(await statusOf(id)).toBe('PAID');
    const { id: request } = (await prisma.returnRequest.findFirst({ where: { purchaseId: id } }))!;
    expect((await call(resolveReturnHandler, OWNER, { params: { id: String(request) }, body: { status: 'APPROVED' } })).statusCode).toBe(200);
    expect((await refund(id)).statusCode).toBe(200);
  });

  it('a request asked for too late promises nothing', async () => {
    expect((await refund(await sold(processor, 40, { asked: 9, status: 'PENDING' }))).body.message).toMatch(/^Refunds can only be issued here within 30 days/);
  });

  it('for 30 days after the approval and no longer', async () => {
    expect((await refund(await sold(processor, 65, { asked: 36, answered: 29.9 }))).statusCode).toBe(200);
    expect((await refund(await sold(processor, 65, { asked: 36, answered: 30.1 }))).statusCode).toBe(400);
  });

  it('is for the seller alone: an admin, a dispute and another organizer get what they got', async () => {
    const run = processor === 'SQUARE' ? executeVerifiedSquareRefund : executeVerifiedRefund;
    const id = await sold(processor, 40, { asked: 11, answered: 5 });
    expect((await refund(id, OTHER_OWNER)).statusCode).toBe(403);
    const until = new Date(Date.now() + 25 * DAY).toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'America/Detroit' });
    expect(await refund(id, ADMIN)).toMatchObject({ statusCode: 400, body: { message: `An admin can only refund a purchase within 30 days of it. The seller approved a return of it and can still refund it on their Payouts page until ${until}.` } });
    expect((await refund(await sold(processor, 40), ADMIN)).body.message).toMatch(processor === 'SQUARE' ? /Refund it in the seller's Square Dashboard instead\.$/ : /Give the buyer the money back directly instead\.$/);
    for (const by of ['admin', 'dispute'] as const) await expect(run(id, 20, by)).rejects.toMatchObject({ statusCode: 400, details: { purchaseAgeDays: 40 } });
    expect(await statusOf(id)).toBe('PAID');
    expect((await refund(await sold(processor, 29), ADMIN)).statusCode).toBe(200);
  });

  it('keeps the other checks: one refund at a time, and no more than was paid', async () => {
    const id = await sold(processor, 40, { asked: 11, answered: 5 });
    expect((await refund(id, OWNER, { amount: 25 })).statusCode).toBe(400);
    const both = await Promise.all([refund(id), refund(id)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    const disputed = await sold(processor, 40, { asked: 11, answered: 5 }, { status: 'DISPUTED' });
    expect((await refund(disputed)).statusCode).toBe(400);
  });
});

it('Square takes no refund after a year, so neither do we, and the text does not send anyone to its dashboard', async () => {
  const old = await refund(await sold('SQUARE', 366, { asked: 337, answered: 3 }));
  expect(old).toMatchObject({ statusCode: 400, body: { message: expect.stringContaining('Give the buyer the money back directly instead.') } });
  expect(mockRefundPayment).not.toHaveBeenCalled();
  expect((await refund(await sold('CASH', 366, { asked: 337, answered: 3 }))).statusCode).toBe(200);
});

it('a sale paid part in cash is told both parts', async () => {
  expect((await refund(await sold('SQUARE', 40, undefined, { cashLegAmount: 5 }))).body.message).toMatch(/Refund the card part in your Square Dashboard instead, and hand back the cash part\.$/);
});

it('Payouts lists a purchase with an approved return below the latest 100, and the Orders page says until when it can be refunded', async () => {
  const waiting = await sold('SQUARE', 40, { asked: 11, answered: 5 });
  const [declined, longAgo] = [await sold('SQUARE', 40, { asked: 11, answered: 5, status: 'DENIED' }), await sold('SQUARE', 70, { asked: 41, answered: 35 })];
  await prisma.purchase.createMany({
    data: Array.from({ length: 100 }, (_, i) => ({ id: `${RUN}-new${i}`, amount: 1, status: 'PAID', saleId: STORE, createdAt: ago(1), processor: 'SQUARE' })) as any,
  });
  const { items, count, totals } = (await call(getEarningsBreakdown, OWNER)).body;
  expect(count).toBe(101);
  expect(items[100]).toMatchObject({ purchaseId: waiting, itemTitle: 'Brass lamp', salePrice: 20 });
  expect(totals.grossRevenue).toBe(120);
  expect(items.map((i: any) => i.purchaseId)).not.toEqual(expect.arrayContaining([declined]));

  const until = Object.fromEntries((await call(getOrganizerReturns, OWNER)).body.returnRequests.map((r: any) => [r.purchaseId, r.refundUntil && Math.round((Date.parse(r.refundUntil) - Date.now()) / DAY)]));
  expect(until).toEqual({ [waiting]: 25, [declined]: null, [longAgo]: -5 });
});

it('the Orders page gets what an approval would give: when, and how without the Refund button', async () => {
  const asked = async (...a: Parameters<typeof sold>) => sold(a[0], a[1], { status: 'PENDING', asked: 1, ...a[2] }, a[3]);
  const inTime = await asked('SQUARE', 12);
  const late = await asked('SQUARE', 40, { asked: 9 });
  const cash = await asked('CASH', 40, { asked: 9 });
  const split = await asked('SQUARE', 40, { asked: 9 }, { cashLegAmount: 5 });
  const nearlyAYear = await asked('SQUARE', 355, { asked: 326 });
  const overAYear = await sold('SQUARE', 380, { asked: 351, answered: 20 });
  const rows = Object.fromEntries((await call(getOrganizerReturns, OWNER)).body.returnRequests
    .map((r: any) => [r.purchaseId, [Math.round((Date.parse(r.refundUntil) - Date.now()) / DAY), r.refundElsewhere, r.approvalRefusal]]));
  expect(rows).toEqual({
    [inTime]: [30, 'Refund it in your Square Dashboard.', null],
    [late]: [-10, 'Refund it in your Square Dashboard.', null],
    [cash]: [-10, 'Give the buyer the money back directly.', null],
    [split]: [-10, 'Refund the card part in your Square Dashboard, and hand back the cash part.', null],
    [nearlyAYear]: [10, 'Refund it in your Square Dashboard.', null],
    [overAYear]: [-15, 'Give the buyer the money back directly.', null], // Square's limit of a year, not 30 days after the approval
  });
});

it('older purchases come page by page, each once, also when one is refunded in between', async () => {
  const at = ago(3);
  const all = Array.from({ length: 230 }, (_, i) => `${RUN}-all${String(i).padStart(3, '0')}`);
  // three at the same moment around the first page break
  await prisma.purchase.createMany({
    data: all.map((id, i) => ({ id, amount: 1, status: 'PAID', saleId: STORE, processor: 'SQUARE', createdAt: i > 97 && i < 102 ? at : new Date(at.getTime() + (100 - i) * 60000) })) as any,
  });
  const page = async (before?: string) => (await call(getEarningsBreakdown, OWNER, { query: before === undefined ? {} : { before } })).body;
  const first = await page();
  expect(first.items).toHaveLength(100);
  await prisma.purchase.update({ where: { id: first.items[99].purchaseId }, data: { status: 'REFUNDED' } });
  const second = await page(first.nextBefore);
  const third = await page(second.nextBefore);
  expect([second.items.length, third.items.length, third.nextBefore]).toEqual([100, 30, null]);
  const listed = [first, second, third].flatMap((p) => p.items.map((i: any) => i.purchaseId));
  expect([...listed].sort()).toEqual(all);
  for (const bad of ['', 'x', '2026-13-45T99:00:00.000Z_a', `${first.nextBefore}' or 1=1`]) {
    expect((await call(getEarningsBreakdown, OWNER, { query: { before: bad } })).statusCode).toBe(400);
  }
  expect((await call(getEarningsBreakdown, OTHER_OWNER, { query: { before: first.nextBefore } })).body.items).toEqual([]);
});
