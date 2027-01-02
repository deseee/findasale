/**
 * Return requests on real rows in the test Postgres (2026-12-30): one rule for the button on the receipt and for the request, the
 * real reason of a refusal, the seller hears of a request once, and answers it once. An answer never touches the purchase.
 */
const mockSend = jest.fn(async (..._a: any[]) => ({ sent: true }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: any[]) => mockSend(...a) } } }));

import { prisma } from '../lib/prisma';
import { getMyReceipts } from '../controllers/receiptController';
import { redateSale, updateSale } from '../controllers/saleController';
import { getOrganizerReturns, getReturnRequests, requestReturnHandler, resolveReturnHandler } from '../controllers/returnController';

const RUN = `returns-${Date.now()}`;
const [OWNER, OTHER_OWNER, SHOPPER, STRANGER, ORG, OTHER_ORG] = ['owner', 'owner2', 'shopper', 'stranger', 'org', 'org2'].map((n) => `${RUN}-${n}`);
const HOUR = 3600 * 1000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
let n = 0;

const call = async (handler: any, userId: string, req: Record<string, unknown> = {}) => {
  const roles = userId === OWNER || userId === OTHER_OWNER ? ['USER', 'ORGANIZER'] : ['USER'];
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = JSON.parse(JSON.stringify(b)); return this; } };
  await handler({ user: { id: userId, role: 'USER', roles }, params: {}, body: {}, ...req }, res);
  return res as { statusCode: number; body: any };
};
const ask = (purchaseId: string, reason = 'It wobbles', userId = SHOPPER) => call(requestReturnHandler, userId, { body: { purchaseId, reason } });
const answer = (id: number | string, status: string, userId = OWNER) => call(resolveReturnHandler, userId, { params: { id: String(id) }, body: { status } });

async function sale(over: Record<string, unknown> = {}, organizerId = ORG) {
  const id = `${RUN}-sale-${++n}`;
  await prisma.sale.create({
    data: { id, title: 'Oak Street sale', startDate: ago(72), endDate: ago(1), address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', lat: 42.2, lng: -85.9, organizerId, status: 'PUBLISHED', ...over } as any,
  });
  return id;
}
async function purchase(saleOver: Record<string, unknown> = {}, over: Record<string, unknown> = {}, organizerId = ORG) {
  const saleId = await sale(saleOver, organizerId);
  const id = `${RUN}-purchase-${n}`;
  await prisma.item.create({ data: { id: `${id}-item`, title: 'Brass lamp', price: 20, saleId, organizerId, embedding: [], status: 'SOLD' } as any });
  await prisma.purchase.create({ data: { id, amount: 20, status: 'PAID', userId: SHOPPER, itemId: `${id}-item`, saleId, createdAt: ago(30), ...over } as any });
  return id;
}
const notices = (userId: string) => prisma.notification.findMany({ where: { userId } });
const mailsTo = (userId: string) => mockSend.mock.calls.filter(([mail]) => mail.to === `${userId}@gmail.com`);
/** The notices go out after the answer. */
async function until(done: () => Promise<boolean> | boolean) {
  for (let i = 0; i < 100 && !(await done()); i++) await new Promise((r) => setTimeout(r, 20));
}

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const id of [OWNER, OTHER_OWNER, SHOPPER, STRANGER]) {
    await prisma.user.create({ data: { id, email: `${id}@gmail.com`, name: id === SHOPPER ? 'Dana Shopper' : 'Someone', role: 'USER', roles: ['USER'] } as any });
  }
  await prisma.organizer.create({ data: { id: ORG, userId: OWNER, businessName: 'Oak Street Estates', address: '1 Main St' } });
  await prisma.organizer.create({ data: { id: OTHER_ORG, userId: OTHER_OWNER, businessName: 'Other', address: '2 Main St' } });
});
beforeEach(() => mockSend.mockReset().mockResolvedValue({ sent: true }));
afterEach(async () => {
  // Every notice has its email, so none of this test comes in during the next
  const sent = await prisma.notification.count({ where: { userId: { startsWith: RUN } } });
  await until(() => mockSend.mock.calls.length >= sent);
  await prisma.organizer.update({ where: { id: ORG }, data: { isClaimed: true, isUnmanagedListing: false } });
  await prisma.purchase.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.notification.deleteMany({ where: { userId: { startsWith: RUN } } });
});
afterAll(async () => {
  await prisma.boothCartTransaction.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.saleHub.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.item.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.sale.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.organizer.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.$disconnect();
});

describe('asking', () => {
  it('tells the seller in the app and by email, with the text of the shopper made harmless', async () => {
    const id = await purchase();
    const res = await ask(id, '  <img src=x onerror=alert(1)> broken  ');
    expect(res.statusCode).toBe(201);
    expect(res.body.returnRequest).toMatchObject({ status: 'PENDING' });
    await until(() => mockSend.mock.calls.length > 0);

    const [notice] = await notices(OWNER);
    expect(notice).toMatchObject({ type: 'return_requested', title: 'Return request: Brass lamp', link: '/organizer/orders#returns', channel: 'OPERATIONAL' });
    expect(notice.body).toContain('Dana Shopper asked to return "Brass lamp" ($20.00)');
    const mail = mockSend.mock.calls[0][0];
    expect(mail.to).toBe(`${OWNER}@gmail.com`);
    expect(mail.html).toContain('&lt;img src=x onerror=alert(1)&gt; broken');
    expect(mail.html).not.toContain('<img');
    expect(await notices(SHOPPER)).toHaveLength(0);
  });

  it('a second click, a retry and two at once are one request and one notice', async () => {
    const id = await purchase();
    const both = await Promise.all([ask(id), ask(id), ask(id)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
    const again = await ask(id);
    expect(again.body.code).toBe('RETURN_ALREADY_REQUESTED');
    await until(() => mailsTo(OWNER).length > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(await prisma.returnRequest.count({ where: { purchaseId: id } })).toBe(1);
    expect(await notices(OWNER)).toHaveLength(1);
    expect(mailsTo(OWNER)).toHaveLength(1);
  });

  it('is kept when the notice or its email fails', async () => {
    mockSend.mockRejectedValue(new Error('mail is down'));
    expect((await ask(await purchase())).statusCode).toBe(201);
    const create = jest.spyOn(prisma.notification, 'create').mockRejectedValue(new Error('db') as never);
    expect((await ask(await purchase())).statusCode).toBe(201);
    await until(() => create.mock.calls.length > 0);
    create.mockRestore();
  });

  it('gives the reason of a refusal, and says nothing about a purchase of someone else', async () => {
    const strangers = await ask(await purchase(), 'x', STRANGER);
    const nobodys = await ask(`${RUN}-nope`, 'x', STRANGER);
    expect(strangers.statusCode).toBe(404);
    expect(strangers).toMatchObject({ body: nobodys.body });

    expect((await ask(await purchase({}, { status: 'REFUNDED' }))).body).toEqual({ code: 'ALREADY_REFUNDED', message: 'This purchase has already been refunded.' });
    expect((await ask(await purchase({}, { status: 'PENDING' }))).body.code).toBe('PURCHASE_NOT_PAID');
    const late = await ask(await purchase({ endDate: ago(49) }, { createdAt: ago(60) }));
    expect(late.statusCode).toBe(400);
    expect(late.body.code).toBe('RETURN_WINDOW_CLOSED');
    expect(late.body.message).toMatch(/^The return window for this purchase closed on \w+ \d+, \d{4}\./);

    await prisma.organizer.update({ where: { id: ORG }, data: { isClaimed: false } });
    expect((await ask(await purchase())).body).toMatchObject({ code: 'SELLER_NOT_REACHABLE', message: expect.stringContaining('support@finda.sale') });
    expect(await prisma.returnRequest.count({ where: { purchase: { userId: SHOPPER } } })).toBe(0);
  });

  it('wants a reason, as text and not a book', async () => {
    const id = await purchase();
    for (const reason of ['', '   ', { a: 1 }, 'x'.repeat(1001)]) expect((await ask(id, reason as string)).statusCode).toBe(400);
    expect((await call(requestReturnHandler, SHOPPER, { body: { purchaseId: { contains: '' }, reason: 'x' } })).statusCode).toBe(400);
  });
});

describe('the window, on the receipt and for the request', () => {
  const years = new Date(Date.now() + 3 * 365 * 24 * HOUR);
  it.each<[string, Record<string, unknown>, Record<string, unknown>, boolean, number]>([
    ['47 hours after the sale ended', { endDate: ago(47) }, { createdAt: ago(60) }, true, 1],
    ['49 hours after the sale ended', { endDate: ago(49) }, { createdAt: ago(60) }, false, -1],
    ['a sale with a window of its own', { endDate: ago(49), returnWindowHours: 72 }, { createdAt: ago(60) }, true, 23],
    ['an always-open storefront, 29 days after the purchase', { endDate: years, isOngoing: true }, { createdAt: ago(29 * 24) }, true, 24],
    ['an always-open storefront, 31 days after', { endDate: years, isOngoing: true }, { createdAt: ago(31 * 24) }, false, -24],
    ['an always-open storefront with a window of its own', { endDate: years, isOngoing: true, returnWindowHours: 24 }, { createdAt: ago(25) }, false, -1],
    ['an auction won when the sale had ended', { endDate: ago(100) }, { createdAt: ago(10) }, true, 38],
  ])('%s', async (_name, saleOver, over, open, hoursLeft) => {
    const id = await purchase(saleOver, over);
    const { receipts } = (await call(getMyReceipts, SHOPPER)).body;
    const item = receipts.find((r: any) => r.purchase.id === id).items[0];
    expect(item).toMatchObject({ purchaseId: id, canRequestReturn: open, returnRequest: null });
    expect(Math.round((Date.parse(item.returnDeadline) - Date.now()) / HOUR)).toBe(hoursLeft);
    const res = await ask(id);
    expect(res.statusCode).toBe(open ? 201 : 400);
    if (!open) expect(item.returnRefusal).toEqual(res.body);
  });

  it('an auction win counts from the payment, not from the close of the auction', async () => {
    const hoursLeft = async (id: string) => {
      const { receipts } = (await call(getMyReceipts, SHOPPER)).body;
      return Math.round((Date.parse(receipts.find((r: any) => r.purchase.id === id).items[0].returnDeadline) - Date.now()) / HOUR);
    };
    const win = { createdAt: ago(60), processor: 'SQUARE' };
    // paid 13 hours after the close, two days ago less an hour
    const paid = await purchase({ endDate: ago(60) }, { ...win, squareOrderId: `${RUN}-o1`, squarePaymentLinkId: `${RUN}-l1` });
    await prisma.digitalReceipt.create({ data: { purchaseId: paid, items: [], total: 20, createdAt: ago(47) } });
    expect(await hoursLeft(paid)).toBe(1);
    expect((await ask(paid)).statusCode).toBe(201);
    // paid before the receipt was written at the payment: never short
    const older = await purchase({ endDate: ago(60) }, { ...win, squareOrderId: `${RUN}-o2`, updatedAt: ago(5) });
    expect(await hoursLeft(older)).toBe(43);
    // everything else is written once it is paid: a later change or receipt opens nothing again
    const card = await purchase({ endDate: ago(60) }, { createdAt: ago(60), updatedAt: ago(1) });
    await prisma.digitalReceipt.create({ data: { purchaseId: card, items: [], total: 20 } });
    expect(await hoursLeft(card)).toBe(-12);
  });

  it('the receipt shows the request instead, and nothing about how the seller is set up', async () => {
    const id = await purchase();
    await ask(id);
    const receipt = (await call(getMyReceipts, SHOPPER)).body.receipts[0];
    expect(receipt.items[0]).toMatchObject({ itemId: `${id}-item`, canRequestReturn: false, returnRequest: { status: 'PENDING' } });
    expect(receipt.purchase.sale).toEqual({ id: expect.any(String), title: 'Oak Street sale', organizer: { id: ORG, businessName: 'Oak Street Estates' } });
    expect(JSON.stringify(receipt)).not.toMatch(/isClaimed|isUnmanagedListing|"userId"/);
  });
});

describe('new dates for a sale', () => {
  const ahead = (hours: number) => ago(-hours);
  const redate = (id: string, startDate: Date, endDate: Date) => call(redateSale, OWNER, { params: { id }, body: { startDate: startDate.toISOString(), endDate: endDate.toISOString() } });
  const edit = (id: string, body: object) => call(updateSale, OWNER, { params: { id }, body });
  const deadlineIn = async (id: string) => {
    const { receipts } = (await call(getMyReceipts, SHOPPER)).body;
    return Math.round((Date.parse(receipts.find((r: any) => r.purchase.id === id).items[0].returnDeadline) - Date.now()) / HOUR);
  };
  const saleOf = async (id: string) => (await prisma.purchase.findUnique({ where: { id } }))!.saleId!;

  it.each([
    ['the date picker', (id: string) => redate(id, ahead(100), ahead(150))],
    ['the edit page', (id: string) => edit(id, { startDate: ahead(100).toISOString(), endDate: ahead(150).toISOString() })],
  ])('moved with %s to later: what was sold in the first round keeps its deadline, what is sold now has the new one', async (_name, move) => {
    const closed = await purchase({ startDate: ago(200), endDate: ago(150) }, { createdAt: ago(170) });
    const saleId = await saleOf(closed);
    const open = `${closed}-b`; // an auction win paid a day ago
    await prisma.purchase.create({ data: { id: open, amount: 20, status: 'PAID', userId: SHOPPER, saleId, createdAt: ago(24), updatedAt: ago(20) } });
    expect((await move(saleId)).statusCode).toBe(200);
    expect(await prisma.sale.findUnique({ where: { id: saleId } })).toMatchObject({ endDate: expect.any(Date) });
    expect([await deadlineIn(closed), await deadlineIn(open)]).toEqual([-102, 24]);
    expect((await ask(closed)).body.code).toBe('RETURN_WINDOW_CLOSED');
    expect((await ask(open)).statusCode).toBe(201);
    expect(Math.round((Date.now() - (await prisma.purchase.findUnique({ where: { id: open } }))!.updatedAt.getTime()) / HOUR)).toBe(20);

    const fresh = `${closed}-c`;
    await prisma.purchase.create({ data: { id: fresh, amount: 20, status: 'PAID', userId: SHOPPER, saleId, createdAt: ago(1) } });
    expect(await deadlineIn(fresh)).toBe(150 + 48);
    // and once more
    expect((await redate(saleId, ahead(300), ahead(350))).statusCode).toBe(200);
    expect([await deadlineIn(closed), await deadlineIn(open), await deadlineIn(fresh)]).toEqual([-102, 24, 350 + 48]);
  });

  it('a sale that goes on for longer is the same sale: its end counts for everyone', async () => {
    const id = await purchase({ startDate: ago(20), endDate: ahead(4) }, { createdAt: ago(10) });
    expect((await redate(await saleOf(id), ago(20), ahead(28))).statusCode).toBe(200);
    expect(await deadlineIn(id)).toBe(28 + 48);
  });

  it('a new title changes nothing, and a storefront that becomes a dated sale keeps the 30 days of what it sold', async () => {
    const id = await purchase({ saleType: 'RETAIL', isOngoing: true, endDate: ahead(9000) }, { createdAt: ago(24 * 24) });
    const old = await purchase({ endDate: ago(60) }, { createdAt: ago(70) });
    expect((await edit(await saleOf(old), { title: 'Oak Street estate' })).statusCode).toBe(200);
    expect(await prisma.purchase.findUnique({ where: { id: old } })).toMatchObject({ returnsUntil: null });
    expect((await edit(await saleOf(id), { saleType: 'ESTATE', startDate: ago(2).toISOString(), endDate: ahead(20).toISOString() })).statusCode).toBe(200);
    expect(await deadlineIn(id)).toBe(6 * 24);
  });
});

describe('answering', () => {
  const requested = async (over: Record<string, unknown> = {}) => {
    const purchaseId = await purchase({}, over);
    const id = (await ask(purchaseId)).body.returnRequest.id as number;
    await until(async () => (await notices(OWNER)).length > 0);
    return { purchaseId, id };
  };

  it('is for the organizer who sold it', async () => {
    const { id } = await requested();
    expect((await answer(id, 'APPROVED', OTHER_OWNER)).statusCode).toBe(404);
    expect((await answer(id, 'APPROVED', SHOPPER)).statusCode).toBe(403);
    expect((await answer(id, 'PENDING')).statusCode).toBe(400);
    expect((await answer('1 or 1', 'APPROVED')).statusCode).toBe(404);
    expect(await prisma.returnRequest.findUnique({ where: { id } })).toMatchObject({ status: 'PENDING', resolvedAt: null });
  });

  it('counts once, tells the shopper once and leaves the purchase alone', async () => {
    const { id, purchaseId } = await requested();
    const before = await prisma.purchase.findUnique({ where: { id: purchaseId } });
    const both = await Promise.all([answer(id, 'APPROVED'), answer(id, 'DENIED')]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const { status } = (await prisma.returnRequest.findUnique({ where: { id } }))!;
    const again = await answer(id, 'DENIED');
    expect(again).toMatchObject({ statusCode: 409, body: { message: `This return request was already ${status === 'APPROVED' ? 'approved' : 'declined'}.` } });
    await until(() => mailsTo(SHOPPER).length > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(await notices(SHOPPER)).toHaveLength(1);
    expect(mailsTo(SHOPPER)).toHaveLength(1);
    expect(await prisma.purchase.findUnique({ where: { id: purchaseId } })).toEqual(before);
  });

  it('an approved return cannot be asked for again, a declined one can while the window is open', async () => {
    const yes = await requested();
    await answer(yes.id, 'APPROVED');
    expect((await ask(yes.purchaseId)).body.code).toBe('RETURN_ALREADY_APPROVED');
    const no = await requested();
    await answer(no.id, 'DENIED');
    await until(async () => (await notices(SHOPPER)).length > 1);
    expect((await notices(SHOPPER)).map((x) => [x.title, x.link])).toContainEqual(['Return declined: Brass lamp', '/shopper/history?view=receipts&tab=returns']);
    expect((await ask(no.purchaseId)).statusCode).toBe(201);
  });

  it('three times is the limit, and the receipt says where to go then', async () => {
    const { id, purchaseId } = await requested();
    await answer(id, 'DENIED');
    for (let i = 0; i < 2; i++) await answer((await ask(purchaseId)).body.returnRequest.id, 'DENIED');
    const fourth = await ask(purchaseId);
    expect(fourth).toMatchObject({ statusCode: 400, body: { code: 'RETURN_LIMIT_REACHED', message: expect.stringContaining('use Report Issue on your receipt') } });
    const { receipts } = (await call(getMyReceipts, SHOPPER)).body;
    expect(receipts.find((r: any) => r.purchase.id === purchaseId).items[0]).toMatchObject({ canRequestReturn: false, returnRefusal: fourth.body });
    expect(await prisma.returnRequest.count({ where: { purchaseId } })).toBe(3);
  });

  it.each([
    ['REFUNDED', true, 'already been refunded'],
    ['REFUNDING', false, 'being made right now'],
    ['DISPUTED', false, 'disputed this payment with their bank'],
    ['DISPUTE_LOST', false, 'got the money back'],
  ])('a request on a %s purchase waits for nobody, and cannot be answered', async (status, refunded, why) => {
    const waiting = await requested();
    const { id, purchaseId } = await requested();
    await prisma.purchase.update({ where: { id: purchaseId }, data: { status } });
    const { body } = await call(getOrganizerReturns, OWNER);
    expect(body.pendingCount).toBe(1);
    expect(body.returnRequests.map((r: any) => [r.id, r.refunded, r.settled])).toEqual([[waiting.id, false, null], [id, refunded, expect.stringContaining(why)]]);
    for (const status of ['APPROVED', 'DENIED']) {
      expect(await answer(id, status)).toMatchObject({ statusCode: 409, body: { message: expect.stringContaining(why) } });
    }
    expect(await prisma.returnRequest.findUnique({ where: { id } })).toMatchObject({ status: 'PENDING', resolvedAt: null });
    await new Promise((r) => setTimeout(r, 100));
    expect(await notices(SHOPPER)).toHaveLength(0);
  });

  it('a refunded purchase keeps its receipt, which says so', async () => {
    const { purchaseId } = await requested();
    await prisma.purchase.update({ where: { id: purchaseId }, data: { status: 'REFUNDED' } });
    const { receipts } = (await call(getMyReceipts, SHOPPER)).body;
    expect(receipts).toHaveLength(1);
    expect(receipts[0].items[0]).toMatchObject({ refunded: true, canRequestReturn: false });
  });

  it('the list has the open ones first, and only from sales of their own', async () => {
    const first = await requested();
    const second = await requested();
    await answer(second.id, 'APPROVED');
    await prisma.purchase.update({ where: { id: second.purchaseId }, data: { status: 'REFUNDED' } });
    const { body } = await call(getOrganizerReturns, OWNER);
    expect(body.pendingCount).toBe(1);
    expect(body.returnRequests.map((r: any) => [r.id, r.status, r.refunded])).toEqual([[first.id, 'PENDING', false], [second.id, 'APPROVED', true]]);
    expect(body.returnRequests[0]).toMatchObject({ itemTitle: 'Brass lamp', saleTitle: 'Oak Street sale', buyerName: 'Dana Shopper', price: 20, reason: 'It wobbles', onPayouts: true });
    expect((await call(getOrganizerReturns, OTHER_OWNER)).body).toEqual({ pendingCount: 0, returnRequests: [] });
    expect((await call(getOrganizerReturns, SHOPPER)).statusCode).toBe(403);
    expect((await call(getReturnRequests, SHOPPER)).body.returnRequests).toHaveLength(2);
  });

  it('an open one is listed however many newer ones are settled', async () => {
    const { id } = await requested({ createdAt: ago(40) });
    await prisma.returnRequest.update({ where: { id }, data: { requestedAt: ago(20) } });
    const other = await purchase({}, { status: 'REFUNDED' });
    await prisma.returnRequest.createMany({ data: Array.from({ length: 105 }, () => ({ purchaseId: other, reason: 'x', requestedAt: ago(2) })) });
    const { body } = await call(getOrganizerReturns, OWNER);
    expect(body.pendingCount).toBe(1);
    expect(body.returnRequests).toHaveLength(100);
    expect(body.returnRequests[0]).toMatchObject({ id, settled: null });
    expect(new Set(body.returnRequests.map((r: any) => r.id)).size).toBe(100);
  });

  it('requests nobody answered before the refund do not push out the ones that still have to be refunded, or newer answers', async () => {
    const approved = await requested();
    await answer(approved.id, 'APPROVED');
    await prisma.returnRequest.update({ where: { id: approved.id }, data: { requestedAt: ago(20) } });
    const declined = await requested();
    await answer(declined.id, 'DENIED');
    const other = await purchase({}, { status: 'REFUNDED' });
    await prisma.returnRequest.createMany({ data: Array.from({ length: 105 }, () => ({ purchaseId: other, reason: 'x', requestedAt: ago(10) })) });
    const ids = (await call(getOrganizerReturns, OWNER)).body.returnRequests.map((r: any) => r.id);
    expect(ids).toHaveLength(100);
    expect(ids.slice(0, 2)).toEqual([approved.id, declined.id]);
  });

  it('at a register shared by booths a return can be approved for 30 days, and declined after that', async () => {
    const hubId = `${RUN}-hub-${++n}`;
    await prisma.saleHub.create({ data: { id: hubId, name: 'Mall', slug: hubId, organizerId: ORG, lat: 42, lng: -85 } as any });
    await prisma.boothCartTransaction.create({ data: { id: `${hubId}-cart`, hubId } });
    const [soon, late] = await Promise.all([29.9, 30.1].map(async (days, i) => {
      const id = `${RUN}-purchase-${n}-${i}`;
      await prisma.purchase.create({ data: { id, amount: 7, status: 'PAID', userId: SHOPPER, processor: 'SQUARE', boothCartTransactionId: `${hubId}-cart`, createdAt: ago(40 * 24) } });
      return (await prisma.returnRequest.create({ data: { purchaseId: id, reason: 'x', requestedAt: ago(days * 24) } })).id;
    }));
    const rows = (await call(getOrganizerReturns, OWNER)).body.returnRequests;
    expect(rows.map((r: any) => [r.id, r.approvalRefusal, Date.parse(r.refundUntil) > Date.now()])).toEqual([
      [soon, null, true],
      [late, 'A return at a register shared by booths can only be approved within 30 days of the request. You can still decline it.', false],
    ]);
    expect(rows[0].refundElsewhere).toBe("Refund it in the booth's Square Dashboard.");
    expect(await answer(late, 'APPROVED')).toMatchObject({ statusCode: 409, body: { message: expect.stringMatching(/within 30 days of the request.*The shopper was not sent an answer\.$/) } });
    expect(await prisma.returnRequest.findUnique({ where: { id: late } })).toMatchObject({ status: 'PENDING', resolvedAt: null });
    expect((await answer(late, 'DENIED')).statusCode).toBe(200);
    expect((await answer(soon, 'APPROVED')).statusCode).toBe(200);
  });

  it('something bought at a register shared by booths is answered by the organizer of the hub', async () => {
    const hubId = `${RUN}-hub-${++n}`;
    await prisma.saleHub.create({ data: { id: hubId, name: 'Mall', slug: hubId, organizerId: ORG, lat: 42, lng: -85 } as any });
    await prisma.boothCartTransaction.create({ data: { id: `${hubId}-cart`, hubId } });
    const id = `${RUN}-purchase-${n}`;
    await prisma.purchase.create({ data: { id, amount: 7, status: 'PAID', userId: SHOPPER, boothCartTransactionId: `${hubId}-cart`, createdAt: ago(3) } });
    const res = await ask(id);
    expect(res.statusCode).toBe(201);
    await until(async () => (await notices(OWNER)).length > 0);
    expect(await notices(OWNER)).toHaveLength(1);
    expect((await call(getOrganizerReturns, OWNER)).body.returnRequests[0]).toMatchObject({ onPayouts: false, itemTitle: 'Purchase' });
    expect((await answer(res.body.returnRequest.id, 'DENIED', OTHER_OWNER)).statusCode).toBe(404);
    expect((await answer(res.body.returnRequest.id, 'DENIED')).statusCode).toBe(200);
  });
});
