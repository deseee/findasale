/** Vendor booth Finix onboarding: both routes are off unless switched on, and the sandbox never runs on a production server. */
const mockFindUnique = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: { vendorBooth: { findUnique: (...a: unknown[]) => mockFindUnique(...a) } } }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('axios', () => ({ __esModule: true, default: { create: jest.fn() } }));

import { getVendorBoothFinixStatus, startVendorBoothFinixOnboarding } from '../controllers/finixConnectController';

const KEYS = ['FINIX_BOOTH_ONBOARDING_ENABLED', 'FINIX_ENVIRONMENT', 'NODE_ENV'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const env = (values: Partial<Record<(typeof KEYS)[number], string>>) => {
  for (const k of KEYS) {
    const v = k in values ? values[k] : saved[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};
const call = async (handler: any) => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  const readBody = jest.fn();
  const req: any = { user: { id: 'u1' }, params: { vendorBoothId: 'b1' } };
  Object.defineProperty(req, 'body', { get: () => { readBody(); return {}; } });
  await handler(req, res);
  return { status: res.status.mock.calls[0][0], readBody };
};

beforeEach(() => {
  mockFindUnique.mockReset().mockResolvedValue({ id: 'b1', userId: 'u1', deletedAt: null, finixOnboarded: false });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => env({}));

describe.each([
  ['status', getVendorBoothFinixStatus, 200],
  ['onboard', startVendorBoothFinixOnboarding, 400], // 400: past the switch, the empty form is refused
])('%s', (_name, handler, whenOn) => {
  it.each([undefined, '', 'false', '1', 'TRUE'])('404 with the switch at %p: body not read, nothing looked up', async (value) => {
    env({ FINIX_BOOTH_ONBOARDING_ENABLED: value });
    const { status, readBody } = await call(handler);
    expect(status).toBe(404);
    expect(readBody).not.toHaveBeenCalled();
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it('runs when switched on', async () => {
    env({ FINIX_BOOTH_ONBOARDING_ENABLED: 'true' });
    expect((await call(handler)).status).toBe(whenOn);
  });

  it('on a production server it needs the production environment', async () => {
    env({ FINIX_BOOTH_ONBOARDING_ENABLED: 'true', NODE_ENV: 'production', FINIX_ENVIRONMENT: 'sandbox' });
    const refused = await call(handler);
    expect(refused.status).toBe(503);
    expect(refused.readBody).not.toHaveBeenCalled();
    env({ FINIX_BOOTH_ONBOARDING_ENABLED: 'true', NODE_ENV: 'production', FINIX_ENVIRONMENT: 'production' });
    expect((await call(handler)).status).toBe(whenOn);
  });
});
