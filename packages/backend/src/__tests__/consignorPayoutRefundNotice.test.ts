/**
 * services/consignorPayoutRefundNotice.ts: a refund or dispute on a sale that was already paid out to a consignor writes
 * a payout event and tells the workspace owner in the app, and can never fail the refund.
 */
jest.mock('../lib/prisma', () => ({
  prisma: {
    consignorPayoutItem: { findMany: jest.fn() },
    purchase: { findUnique: jest.fn() },
    organizerWorkspace: { findUnique: jest.fn() },
    consignorPayoutEvent: { create: jest.fn() },
  },
}));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn() }));

import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { noteRefundAfterPaidPayout } from '../services/consignorPayoutRefundNotice';

const db: any = prisma;
const notify = createNotification as jest.Mock;

const line = {
  payoutId: 'po1',
  itemId: 'i1',
  consignorId: 'c1',
  workspaceId: 'ws1',
  titleSnapshot: 'Lamp',
  consignorShare: 25,
  consignor: { name: 'Alex' },
  payout: { settlementBatchId: 'b1', status: 'PAID' },
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  db.consignorPayoutItem.findMany.mockResolvedValue([line]);
  db.purchase.findUnique.mockResolvedValue({ status: 'REFUNDED', amount: 50, refundedAmount: 50 });
  db.organizerWorkspace.findUnique.mockResolvedValue({ owner: { userId: 'owner1' } });
  db.consignorPayoutEvent.create.mockResolvedValue({});
  notify.mockResolvedValue({});
});
afterEach(() => jest.restoreAllMocks());

it.each([
  ['a full refund', { status: 'REFUNDED', amount: 50, refundedAmount: 50 }, 'PURCHASE_REFUNDED', 'refunded $50.00'],
  ['a partial refund', { status: 'PAID', amount: 50, refundedAmount: 10 }, 'PURCHASE_REFUNDED', 'partly refunded ($10.00 of $50.00)'],
  ['a dispute', { status: 'DISPUTED', amount: 50, refundedAmount: null }, 'PURCHASE_DISPUTED', 'disputed the payment'],
  ['a lost dispute', { status: 'DISPUTE_LOST', amount: 50, refundedAmount: null }, 'PURCHASE_DISPUTED', 'dispute was lost'],
])('%s writes one event on the payout and one in-app notice to the owner', async (_n, purchase, type, words) => {
  db.purchase.findUnique.mockResolvedValue(purchase);
  await noteRefundAfterPaidPayout('p1');
  expect(db.consignorPayoutEvent.create).toHaveBeenCalledTimes(1);
  const event = db.consignorPayoutEvent.create.mock.calls[0][0].data;
  expect(event).toMatchObject({ payoutId: 'po1', batchId: 'b1', consignorId: 'c1', workspaceId: 'ws1', type, fromStatus: 'PAID', toStatus: 'PAID' });
  expect(event.note).toContain(words);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0][0]).toMatchObject({ userId: 'owner1', link: '/organizer/consignors/c1' });
  expect(notify.mock.calls[0][0].sendEmail).toBeUndefined();
  expect(notify.mock.calls[0][0].body).toContain('$25.00');
});

it('only looks at live lines of paid payouts, and does nothing when there is none', async () => {
  db.consignorPayoutItem.findMany.mockResolvedValue([]);
  await noteRefundAfterPaidPayout('p1');
  expect(db.consignorPayoutItem.findMany.mock.calls[0][0].where).toEqual({
    purchaseId: 'p1',
    activeItemKey: { not: null },
    payout: { status: { in: ['PAID', 'COMPLETED'] } },
  });
  expect(db.consignorPayoutEvent.create).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it('never throws', async () => {
  db.consignorPayoutItem.findMany.mockRejectedValue(new Error('db down'));
  await expect(noteRefundAfterPaidPayout('p1')).resolves.toBeUndefined();
  db.consignorPayoutItem.findMany.mockResolvedValue([line]);
  notify.mockRejectedValue(new Error('notify down'));
  await expect(noteRefundAfterPaidPayout('p1')).resolves.toBeUndefined();
});
