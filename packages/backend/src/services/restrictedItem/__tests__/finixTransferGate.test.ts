/**
 * createFinixTransfer has the restricted-item gate built in (2026-11-06): no caller can reach Finix for a blocked item.
 * Finix's HTTP client is mocked; the assertion is that it is never even obtained on a block.
 */
const mockPost = jest.fn();
const mockGet = jest.fn();
const mockGetFinixClient = jest.fn(() => ({ post: mockPost, get: mockGet }));
jest.mock('../../finixConnectService', () => ({ getFinixClient: () => mockGetFinixClient() }));
const mockAssert = jest.fn();
jest.mock('../cardPaymentGate', () => ({
  ...jest.requireActual('../cardPaymentGate'),
  assertCardAllowedForItems: (...a: any[]) => mockAssert(...a),
}));
const mockOrgFind = jest.fn();
jest.mock('../../../lib/prisma', () => ({ prisma: { organizer: { findFirst: (...a: any[]) => mockOrgFind(...a) } } }));

import { createFinixReversal, createFinixTransfer } from '../../finixPaymentService';
import { decideCardSplit } from '../cardPaymentGate';

const base = { merchantId: 'MU1', source: 'PI1', amountCents: 5000, organizerId: 'org-1', idempotencyKey: 'key-1' };

beforeEach(() => {
  mockPost.mockReset();
  mockGet.mockReset();
  mockGetFinixClient.mockClear();
  mockAssert.mockReset();
  mockOrgFind.mockReset();
  mockOrgFind.mockResolvedValue({ id: 'org-1' });
});

it('refuses when the Finix merchant is not the named organizer\'s (no organizer/merchant mix-and-match)', async () => {
  mockOrgFind.mockResolvedValue(null);
  const r = await createFinixTransfer({ ...base, lines: [{ itemId: 'lamp', amountCents: 5000 }] });
  expect(r.ok === false && r.code).toBe('CARD_GATE_MERCHANT_MISMATCH');
  expect(mockOrgFind.mock.calls[0][0].where).toEqual({ id: 'org-1', finixMerchantId: 'MU1' });
  expect(mockAssert).not.toHaveBeenCalled();
  expect(mockPost).not.toHaveBeenCalled();
});

it('refuses with no Finix call when any line is restricted, and passes FINIX as the processor', async () => {
  mockAssert.mockImplementation(async (processor: string, lines: any[], organizerId: string) =>
    decideCardSplit({ processor, organizerId, organizerCardSuspended: false, lines, classes: new Map([['ring', { cls: 'JEWELRY', reason: null }]]) }),
  );
  const r = await createFinixTransfer({ ...base, lines: [{ itemId: 'ring', amountCents: 5000 }] });
  expect(r.ok).toBe(false);
  expect(r.ok === false && r.code).toBe('CARD_PAYMENT_BLOCKED');
  expect(r.ok === false && r.cardGate?.split.blockedItems[0].restrictedClass).toBe('JEWELRY');
  expect(mockAssert.mock.calls[0][0]).toBe('FINIX');
  expect(mockGetFinixClient).not.toHaveBeenCalled();
  expect(mockPost).not.toHaveBeenCalled();
});

it('requires item lines, and lines that sum to the transfer amount (no hiding a blocked item behind a small line)', async () => {
  const noLines = await createFinixTransfer({ ...base, lines: [] });
  expect(noLines.ok === false && noLines.code).toBe('CARD_GATE_LINES_REQUIRED');
  const short = await createFinixTransfer({ ...base, lines: [{ itemId: 'lamp', amountCents: 100 }] });
  expect(short.ok === false && short.code).toBe('CARD_GATE_LINES_MISMATCH');
  expect(mockAssert).not.toHaveBeenCalled();
  expect(mockPost).not.toHaveBeenCalled();
});

it('allowed lines reach Finix unchanged', async () => {
  mockAssert.mockImplementation(async (processor: string, lines: any[], organizerId: string) =>
    decideCardSplit({ processor, organizerId, organizerCardSuspended: false, lines, classes: new Map([['lamp', { cls: 'NONE', reason: null }]]) }),
  );
  mockPost.mockResolvedValue({ data: { id: 'TR1', state: 'SUCCEEDED' } });
  const r = await createFinixTransfer({ ...base, lines: [{ itemId: 'lamp', amountCents: 5000 }] });
  expect(r.ok).toBe(true);
  expect(mockPost).toHaveBeenCalledWith('/transfers', expect.objectContaining({ merchant: 'MU1', amount: 5000 }));
  expect(JSON.stringify(mockPost.mock.calls[0][1])).not.toContain('lines');
});

describe('what a failed call is reported as', () => {
  const charge = (extra: Record<string, unknown> = {}) => createFinixTransfer({ ...base, lines: [{ itemId: 'lamp', amountCents: 5000 }], ...extra } as any);
  const duplicate = { response: { status: 422, data: { _embedded: { errors: [{ transfer: 'TR9' }] } } } };
  const code = (r: Awaited<ReturnType<typeof createFinixTransfer>>) => (r.ok ? 'ok' : r.code);

  beforeEach(() => { mockAssert.mockResolvedValue({ allCardAllowed: true }); });

  it('refuses without an idempotency key, before anything is sent', async () => {
    expect(code(await charge({ idempotencyKey: '' }))).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it.each([
    ['a timeout', { code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' }],
    ['a dropped connection', { code: 'ECONNRESET', message: 'socket hang up' }],
    ['a gateway error', { response: { status: 502, data: {} } }],
  ])('%s is an unknown outcome, not a decline', async (_name, err) => {
    mockPost.mockRejectedValue(err);
    const r = await charge();
    expect(code(r)).toBe('FINIX_OUTCOME_UNKNOWN');
    expect(r.ok === false && r.message).not.toMatch(/declined/i);
    expect(code(await createFinixReversal('TR1', 100))).toBe('FINIX_OUTCOME_UNKNOWN');
  });

  it('a refused request is still a failure', async () => {
    mockPost.mockRejectedValue({ response: { status: 422, data: {} } });
    expect(code(await charge())).toBe('FINIX_REQUEST_FAILED');
  });

  it('a duplicate key is a success only for the same amount and merchant', async () => {
    mockPost.mockRejectedValue(duplicate);
    const original = { id: 'TR9', state: 'SUCCEEDED', amount: 5000, merchant: 'MU1' };
    mockGet.mockResolvedValue({ data: original });
    expect(await charge()).toEqual(expect.objectContaining({ ok: true, transferId: 'TR9' }));
    for (const other of [{ amount: 100 }, { merchant: 'MU2' }, { merchant: undefined }]) {
      mockGet.mockResolvedValue({ data: { ...original, ...other } });
      expect(code(await charge())).toBe('IDEMPOTENCY_KEY_MISMATCH');
    }
    mockGet.mockRejectedValue(new Error('no answer'));
    expect(code(await charge())).toBe('FINIX_OUTCOME_UNKNOWN');
  });
});
