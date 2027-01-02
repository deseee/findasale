/** The winner mail shows the item title as text. */
const mockSend = jest.fn();
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
jest.mock('../../lib/prisma', () => ({
  prisma: {
    item: { findMany: jest.fn(async () => [{ id: 'i1' }]) },
    $transaction: jest.fn(async () => ({
      status: 'SUCCESS',
      item: { id: 'i1', title: 'Clock <a href="https://example.com">here</a>', sale: { id: 's1', organizer: null } },
      highestBid: { userId: 'u1', user: { email: 'winner@example.com' } },
      price: 12,
    })),
  },
}));
jest.mock('../../services/restrictedItem/cardPaymentGate', () => ({ gateCardCharge: jest.fn(), defaultGateDeps: jest.fn() }));
jest.mock('../../services/xpService', () => ({
  awardCappedXp: jest.fn(async () => { throw new Error('no XP today'); }), // the winner still gets the mail
  XP_AWARDS: { AUCTION_WIN: 20 },
}));
jest.mock('../../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: any[]) => mockSend(...a) } } }));
jest.mock('../../services/suppressionService', () => ({ suppressionService: { isHardSuppressed: jest.fn(async () => false) } }));
jest.mock('../../services/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../../services/squareCheckoutLinkService', () => ({ createSquareCheckoutLink: jest.fn() }));
jest.mock('../../services/squarePaymentService', () => ({ buildSquareIdempotencyKey: jest.fn() }));
jest.mock('../../services/squarePurchaseEngagementService', () => ({ fireSquarePurchaseEngagement: jest.fn() }));
jest.mock('../../utils/feeCalculator', () => ({}));
jest.mock('../../utils/auctionRules', () => ({ evaluateAuctionReserve: jest.fn() }));
jest.mock('../../services/bulkLot/bulkLotInvariants', () => ({ lotChannelRefusal: jest.fn(async () => null) }));
jest.mock('../../services/bulkLot/bulkLotConfig', () => ({ isBulkLotsEnabled: () => false }));

import { endAuctions } from '../auctionJob';

it('escapes the title', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockSend.mockResolvedValue({ sent: true });
  await endAuctions();
  expect(mockSend).toHaveBeenCalledTimes(1);
  const { html } = mockSend.mock.calls[0][0];
  expect(html).toContain('Clock &lt;a href=');
  expect(html).not.toContain('<a href="https://example.com">');
});
