/** chargeStoredCard and the booth-rent charge tell a decline (Square answered) from no answer at all. */
export {};
var mockPay: any = jest.fn();
var mockCustomer: any = jest.fn();
jest.mock('square', () => ({
  SquareError: class SquareError extends Error {
    statusCode?: number;
    errors?: any[];
  },
}));
jest.mock('../../lib/prisma', () => ({ prisma: {} }));
jest.mock('../squarePaymentService', () => ({
  toSquareMoney: (n: number) => ({ amount: BigInt(n), currency: 'USD' }),
  buildSquareIdempotencyKey: (parts: string[]) => parts.join('|'),
}));
jest.mock('../squareConnectService', () => ({}));
jest.mock('../../utils/tokenCrypto', () => ({}));
jest.mock('../../utils/square', () => {
  const client = () => ({ payments: { create: (...a: any[]) => mockPay(...a) }, customers: { create: (...a: any[]) => mockCustomer(...a) } });
  return { getSquarePlatformClient: client, getSquareClientForMerchant: client };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { SquareError } = require('square');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const billing = require('../squareBillingService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const booth = require('../squareVendorBoothCartService');

const squareError = (statusCode: number | undefined, code: string) => Object.assign(new SquareError(code), { statusCode, errors: [{ code }] });

const savedEnv = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  process.env.SQUARE_PLATFORM_LOCATION_ID = 'loc_1';
  mockPay.mockReset();
  mockCustomer.mockResolvedValue({ customer: { id: 'cust_1' } });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(() => { process.env = savedEnv; });

describe('chargeStoredCard', () => {
  const charge = () => billing.chargeStoredCard({ customerId: 'c', cardId: 'k', amountCents: 100, idempotencyParts: ['a'], note: 'n', referenceId: 'r' });

  it('a decline is an answer', async () => {
    mockPay.mockRejectedValue(squareError(402, 'CARD_DECLINED'));
    const r = await charge();
    expect(r.ok).toBe(false);
    expect(r.code).toBe('CARD_DECLINED');
    expect(r.unanswered).toBeUndefined();
  });

  it('a server error and a lost connection are not', async () => {
    mockPay.mockRejectedValueOnce(squareError(503, 'SERVICE_UNAVAILABLE'));
    expect((await charge()).unanswered).toBe(true);
    mockPay.mockRejectedValueOnce(new Error('socket hang up'));
    expect((await charge()).unanswered).toBe(true);
  });
});

describe('chargeVendorBoothFeeOnHubOwnerAccount', () => {
  const charge = (attemptNumber: number) =>
    booth.chargeVendorBoothFeeOnHubOwnerAccount({ hubOwnerAccessToken: 't', sharedCardId: 'k', amountCents: 100, vendorBoothId: 'b1', hubId: 'h1', chargeId: 'ch1', attemptNumber });

  it('names the customer and makes one per charge row', async () => {
    mockPay.mockResolvedValue({ payment: { id: 'p1', status: 'COMPLETED' } });
    await charge(1);
    await charge(1);
    expect(mockCustomer.mock.calls[0][0].companyName).toBe('FindA.Sale booth b1');
    expect(mockCustomer.mock.calls[0][0].idempotencyKey).toBeTruthy();
    expect(mockCustomer.mock.calls[1][0].idempotencyKey).toBe(mockCustomer.mock.calls[0][0].idempotencyKey);
    expect(mockPay.mock.calls[1][0].idempotencyKey).toBe(mockPay.mock.calls[0][0].idempotencyKey);
  });

  it('a later attempt gets its own payment key', async () => {
    mockPay.mockResolvedValue({ payment: { id: 'p1', status: 'COMPLETED' } });
    for (const n of [1, 2, 3]) await charge(n);
    expect(new Set(mockPay.mock.calls.map((c: any[]) => c[0].idempotencyKey)).size).toBe(3);
  });

  it('returns a decline and throws when the outcome is unknown', async () => {
    mockPay.mockRejectedValueOnce(squareError(402, 'CARD_DECLINED'));
    expect((await charge(1)).ok).toBe(false);
    for (const err of [squareError(500, 'INTERNAL_SERVER_ERROR'), squareError(400, 'IDEMPOTENCY_KEY_REUSED'), new Error('timeout')]) {
      mockPay.mockRejectedValueOnce(err);
      await expect(charge(1)).rejects.toBe(err);
    }
  });
});
