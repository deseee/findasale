/**
 * The stored form of the eBay tokens (services/ebayTokenStore.ts), refreshing them (services/ebayHttp.ts) and converting
 * the rows already there (scripts/ebay-token-encryption.ts). The table is an in-memory stand-in that honours the `where`
 * of an update, so what a second writer does in between is really tested. No network, no database.
 */
type Row = { id: string; organizerId: string; accessToken: string; refreshToken: string; tokenExpiresAt: Date; lastErrorMessage: string | null };
let mockRows: Row[] = [];
let mockBeforeUpdate: (() => void) | null = null;
const mockSame = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
const mockFind = (where: Record<string, unknown>) => mockRows.filter((r) => Object.keys(where).every((k) => mockSame((r as any)[k], where[k])));
const mockPrisma: any = {
  ebayConnection: {
    findMany: jest.fn(async () => mockRows.map((r) => ({ ...r }))),
    findUnique: jest.fn(async ({ where }: any) => (mockFind(where)[0] ? { ...mockFind(where)[0] } : null)),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hook = mockBeforeUpdate;
      mockBeforeUpdate = null;
      hook?.();
      const hit = mockFind(where);
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
  },
  $disconnect: jest.fn(async () => undefined),
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));

const KEY = '11'.repeat(32);
const OTHER_KEY = '22'.repeat(32);
const env = { ...process.env };
const realFetch = (global as any).fetch;
const mockFetch = jest.fn();
let logged = '';
let sealed: { access: string; refresh: string; otherKey: string };

/** The modules as a fresh process would load them: tokenCrypto reads its key once, when it loads. */
function load(settings: { key?: string; encrypted?: string }) {
  jest.resetModules();
  delete process.env.SOCIAL_TOKEN_ENC_KEY;
  delete process.env.EBAY_TOKENS_ENCRYPTED;
  if (settings.key) process.env.SOCIAL_TOKEN_ENC_KEY = settings.key;
  if (settings.encrypted !== undefined) process.env.EBAY_TOKENS_ENCRYPTED = settings.encrypted;
  return {
    store: require('../services/ebayTokenStore') as typeof import('../services/ebayTokenStore'),
    http: require('../services/ebayHttp') as typeof import('../services/ebayHttp'),
    script: require('../scripts/ebay-token-encryption') as typeof import('../scripts/ebay-token-encryption'),
  };
}

const ACCESS = 'v^1.1#access-old-secret';
const REFRESH = 'v^1.1#refresh-old-secret';
const EXPIRED = () => new Date(Date.now() - 1000);
const VALID = () => new Date(Date.now() + 3600 * 1000);
const row = (extra: Partial<Row> = {}): Row => ({
  id: 'c1', organizerId: 'org1', accessToken: ACCESS, refreshToken: REFRESH, tokenExpiresAt: EXPIRED(), lastErrorMessage: null, ...extra,
});
const answer = (body: Record<string, unknown>, status = 200) => ({ ok: status === 200, status, json: async () => body });
const sentRefreshToken = (n = 0) => new URLSearchParams(mockFetch.mock.calls[n][1].body).get('refresh_token');

beforeAll(() => {
  const { store } = load({ key: KEY });
  sealed = { access: store.ebayTokenForStorage(ACCESS, true), refresh: store.ebayTokenForStorage(REFRESH, true), otherKey: '' };
  sealed.otherKey = load({ key: OTHER_KEY }).store.ebayTokenForStorage(ACCESS, true);
});
beforeEach(() => {
  jest.clearAllMocks();
  logged = '';
  for (const level of ['error', 'warn', 'log'] as const) {
    jest.spyOn(console, level).mockImplementation((...a: unknown[]) => { logged += `${require('util').inspect(a, { depth: 8 })}\n`; });
  }
  Object.assign(process.env, { EBAY_CLIENT_ID: 'id', EBAY_CLIENT_SECRET: 'secret', FRONTEND_URL: 'https://site.example.com' });
  mockRows = [row()];
  mockBeforeUpdate = null;
  mockFetch.mockReset().mockResolvedValue(answer({ access_token: 'access-new-secret', expires_in: 7200 }));
  (global as any).fetch = mockFetch;
});
afterEach(() => {
  // Holds for every test in this file: no token, in either form, in any log line.
  expect(logged).not.toMatch(/-secret|enc:v1:/);
});
afterAll(() => {
  (global as any).fetch = realFetch;
  process.env = env;
});

describe('the two stored forms', () => {
  it('reads both', () => {
    const { store } = load({ key: KEY });
    expect(sealed.access).toMatch(/^enc:v1:/);
    expect(sealed.access).not.toContain('access-old');
    expect([store.readEbayToken(ACCESS), store.readEbayToken(sealed.access)]).toEqual([ACCESS, ACCESS]);
  });

  it('writes the encrypted form only when the setting is "true"', () => {
    for (const encrypted of [undefined, '', 'false', '1']) expect(load({ key: KEY, encrypted }).store.ebayTokenForStorage(ACCESS)).toBe(ACCESS);
    const { store } = load({ key: KEY, encrypted: 'true' });
    expect(store.ebayTokenForStorage(ACCESS)).toMatch(/^enc:v1:/);
    expect(store.convertStoredEbayToken(sealed.access)).toBe(sealed.access);
  });

  it('plain values need no key', async () => {
    mockRows = [row({ tokenExpiresAt: VALID() })];
    const { store, http } = load({});
    expect(store.ebayTokenForStorage(ACCESS)).toBe(ACCESS);
    expect(await http.refreshEbayAccessToken('org1')).toBe(ACCESS);
    mockRows = [row()];
    expect(await http.refreshEbayAccessToken('org1')).toBe('access-new-secret');
    expect(mockRows[0]).toMatchObject({ accessToken: 'access-new-secret', refreshToken: REFRESH });
  });

  it('an encrypted value that cannot be read is an error, never a token', () => {
    const { store } = load({ key: KEY });
    for (const bad of [sealed.otherKey, 'enc:v1:broken', 'enc:v2:aa:bb:cc', `${sealed.access.slice(0, -2)}00`]) {
      expect(() => store.readEbayToken(bad)).toThrow('could not be decrypted');
      expect(store.storedEbayAccessToken({ accessToken: bad }, 'org1')).toBeNull();
    }
    expect(() => load({}).store.readEbayToken(sealed.access)).toThrow('SOCIAL_TOKEN_ENC_KEY is missing or not valid');
    expect(() => load({ encrypted: 'true' }).store.ebayTokenForStorage(ACCESS)).toThrow('SOCIAL_TOKEN_ENC_KEY is missing or not valid');
  });
});

describe('refreshing', () => {
  it.each([
    ['plain, setting off', false, undefined],
    ['plain, setting on', false, 'true'],
    ['encrypted, setting on', true, 'true'],
    ['encrypted, setting off again', true, undefined],
  ])('%s: eBay gets the token itself and the row gets the wanted form', async (_name, stored, encrypted) => {
    if (stored) mockRows = [row({ accessToken: sealed.access, refreshToken: sealed.refresh })];
    const { store, http } = load({ key: KEY, encrypted });
    expect(await http.refreshEbayAccessToken('org1')).toBe('access-new-secret');
    expect(sentRefreshToken()).toBe(REFRESH);
    for (const value of [mockRows[0].accessToken, mockRows[0].refreshToken]) expect(store.isEncryptedEbayToken(value)).toBe(encrypted === 'true');
    expect([mockRows[0].accessToken, mockRows[0].refreshToken].map(store.readEbayToken)).toEqual(['access-new-secret', REFRESH]);
    expect(await http.refreshEbayAccessToken('org1')).toBe('access-new-secret'); // now valid: no second request
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a new refresh token when eBay sends one', async () => {
    mockFetch.mockResolvedValue(answer({ access_token: 'access-new-secret', refresh_token: 'refresh-new-secret' }));
    const { store, http } = load({ key: KEY, encrypted: 'true' });
    await http.refreshEbayAccessToken('org1');
    expect(store.readEbayToken(mockRows[0].refreshToken)).toBe('refresh-new-secret');
  });

  it.each([['valid', VALID], ['expired', EXPIRED]])('with the wrong key (%s token): nothing goes to eBay and the row stays as it is', async (_name, expires) => {
    mockRows = [row({ accessToken: sealed.access, refreshToken: sealed.refresh, tokenExpiresAt: expires() })];
    const before = { ...mockRows[0] };
    const { http } = load({ key: OTHER_KEY, encrypted: 'true' });
    expect(await http.refreshEbayAccessToken('org1')).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockPrisma.ebayConnection.updateMany).not.toHaveBeenCalled();
    expect(mockRows).toEqual([before]);
    expect(logged).toContain('Token refresh error for organizer org1: A stored eBay token could not be decrypted');
  });

  it.each([[undefined], ['true']])('two at the same moment both get a working token and the row holds one of them (setting %s)', async (encrypted) => {
    let n = 0;
    mockFetch.mockImplementation(async () => { n++; return answer({ access_token: `access-${n}-secret`, refresh_token: `refresh-${n}-secret` }); });
    const { store, http } = load({ key: KEY, encrypted });
    const got = await Promise.all([http.refreshEbayAccessToken('org1'), http.refreshEbayAccessToken('org1')]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(got).toEqual(['access-1-secret', 'access-1-secret']);
    expect([mockRows[0].accessToken, mockRows[0].refreshToken].map(store.readEbayToken)).toEqual(['access-1-secret', 'refresh-1-secret']);
  });

  it('a refusal records an error, unless another refresh stored a working token meanwhile', async () => {
    mockFetch.mockResolvedValue(answer({}, 400));
    const { http } = load({ key: KEY });
    expect(await http.refreshEbayAccessToken('org1')).toBeNull();
    expect(mockRows[0]).toMatchObject({ accessToken: ACCESS, refreshToken: REFRESH, lastErrorMessage: 'Token refresh failed: 400' });

    mockRows = [row()];
    mockBeforeUpdate = () => Object.assign(mockRows[0], { accessToken: 'access-other-secret', tokenExpiresAt: VALID() });
    expect(await http.refreshEbayAccessToken('org1')).toBe('access-other-secret');
    expect(mockRows[0].lastErrorMessage).toBeNull();
  });

  it('does not overwrite a reconnect that finished meanwhile', async () => {
    const { http } = load({ key: KEY });
    mockBeforeUpdate = () => Object.assign(mockRows[0], { accessToken: 'access-other-secret', refreshToken: 'refresh-other-secret', tokenExpiresAt: VALID() });
    expect(await http.refreshEbayAccessToken('org1')).toBe('access-other-secret');
    expect(mockRows[0]).toMatchObject({ accessToken: 'access-other-secret', refreshToken: 'refresh-other-secret' });
  });

  it('is not lost when the row is converted meanwhile', async () => {
    const { store, http } = load({ key: KEY, encrypted: 'true' });
    mockBeforeUpdate = () => Object.assign(mockRows[0], { accessToken: sealed.access, refreshToken: sealed.refresh });
    expect(await http.refreshEbayAccessToken('org1')).toBe('access-new-secret');
    expect([mockRows[0].accessToken, mockRows[0].refreshToken].map(store.readEbayToken)).toEqual(['access-new-secret', REFRESH]);
  });

  it('an answer without an access token changes nothing', async () => {
    mockFetch.mockResolvedValue(answer({}));
    expect(await load({ key: KEY }).http.refreshEbayAccessToken('org1')).toBeNull();
    expect(mockRows[0].accessToken).toBe(ACCESS);
  });

  it('a database error that quotes the query is logged by name only', async () => {
    mockPrisma.ebayConnection.updateMany.mockRejectedValueOnce(Object.assign(new Error('accessToken: "access-new-secret"'), { name: 'PrismaClientValidationError' }));
    expect(await load({ key: KEY }).http.refreshEbayAccessToken('org1')).toBeNull();
    expect(logged).toContain('PrismaClientValidationError');
  });
});

describe('converting the rows already there', () => {
  const server = () => row({ id: 'c0', organizerId: 'org0', accessToken: sealed.access, refreshToken: sealed.refresh });
  const forms = () => mockRows.map((r) => [r.accessToken, r.refreshToken].map((v) => v.startsWith('enc:v1:')));

  it('counts only, unless told to write', async () => {
    mockRows = [server(), row()];
    const { script } = load({ key: KEY, encrypted: 'true' });
    expect(await script.run([])).toBe(0);
    expect(mockPrisma.ebayConnection.updateMany).not.toHaveBeenCalled();
    expect(logged).toContain('nothing was changed');
  });

  it('encrypts what is plain, and a second run finds nothing to do', async () => {
    mockRows = [server(), row(), row({ id: 'c2', organizerId: 'org2', accessToken: sealed.access })];
    const { store, script } = load({ key: KEY, encrypted: 'true' });
    expect(await script.run(['--apply'])).toBe(0);
    expect(forms()).toEqual([[true, true], [true, true], [true, true]]);
    for (const r of mockRows) expect([store.readEbayToken(r.accessToken), store.readEbayToken(r.refreshToken)]).toEqual([ACCESS, REFRESH]);
    const after = mockRows.map((r) => ({ ...r }));
    mockPrisma.ebayConnection.updateMany.mockClear();
    expect(await script.run(['--apply'])).toBe(0);
    expect(mockPrisma.ebayConnection.updateMany).not.toHaveBeenCalled();
    expect(mockRows).toEqual(after);
  });

  it('two at the same moment convert each row once', async () => {
    mockRows = [server(), row()];
    const { store } = load({ key: KEY, encrypted: 'true' });
    const run = () => store.convertStoredEbayTokens(mockPrisma, { encrypted: true, write: true });
    await Promise.all([run(), run()]);
    expect(store.readEbayToken(mockRows[1].accessToken)).toBe(ACCESS);
    expect(store.readEbayToken(mockRows[1].refreshToken)).toBe(REFRESH);
  });

  it('keeps what a refresh stored between reading and writing', async () => {
    mockRows = [server(), row()];
    const { store } = load({ key: KEY, encrypted: 'true' });
    mockBeforeUpdate = () => Object.assign(mockRows[1], { accessToken: 'access-other-secret' });
    const result = await store.convertStoredEbayTokens(mockPrisma, { encrypted: true, write: true });
    expect(result).toMatchObject({ converted: 1, changedMeanwhile: 0 });
    expect(store.readEbayToken(mockRows[1].accessToken)).toBe('access-other-secret');
    expect(forms()[1]).toEqual([true, true]);
  });

  it('puts plain values back, and a second run finds nothing to do', async () => {
    mockRows = [server(), row({ accessToken: sealed.access })];
    const { script } = load({ key: KEY });
    for (let i = 0; i < 2; i++) {
      expect(await script.run(['--reverse', '--apply'])).toBe(0);
      for (const r of mockRows) expect(r).toMatchObject({ accessToken: ACCESS, refreshToken: REFRESH });
    }
    expect(mockPrisma.ebayConnection.updateMany).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['encrypting while the server still writes plain values', undefined, ['--apply'], 'is not "true"'],
    ['going back while the server still encrypts', 'true', ['--reverse', '--apply'], 'is still "true"'],
  ])('refuses %s', async (_name, encrypted, args, reason) => {
    mockRows = [server(), row()];
    const before = mockRows.map((r) => ({ ...r }));
    expect(await load({ key: KEY, encrypted }).script.run(args as string[])).toBe(1);
    expect(mockRows).toEqual(before);
    expect(logged).toContain(reason);
  });

  it('refuses to encrypt with a key the server has not been seen to use', async () => {
    const { script } = load({ key: KEY, encrypted: 'true' });
    expect(await script.run(['--apply'])).toBe(1);
    expect(logged).toContain('has not stored an encrypted token yet');
    mockRows = [server(), row()];
    expect(await load({ key: OTHER_KEY, encrypted: 'true' }).script.run(['--apply'])).toBe(1);
    expect(mockRows[1]).toMatchObject({ accessToken: ACCESS, refreshToken: REFRESH });
  });

  it('going back leaves a value it cannot read as it is, says so, and converts the rest', async () => {
    mockRows = [server(), row({ accessToken: sealed.otherKey })];
    expect(await load({ key: KEY }).script.run(['--reverse', '--apply'])).toBe(1);
    expect(mockRows[0].accessToken).toBe(ACCESS);
    expect(mockRows[1].accessToken).toBe(sealed.otherKey);
    expect(logged).toContain('org1');
  });

  it('does not run with an option it does not know', async () => {
    expect(await load({ key: KEY }).script.run(['--aply'])).toBe(1);
    expect(mockPrisma.ebayConnection.findMany).not.toHaveBeenCalled();
  });
});
