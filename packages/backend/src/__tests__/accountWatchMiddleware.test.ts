/**
 * middleware/accountWatch behind the same two proxy hops as production: whose address is judged, what is refused, and
 * what is never watched. The quarantine itself is mocked here and tested in quarantineService.test.ts.
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';

const mockOwn = new Set<string>();
const mockBlocked = new Set<string>();
jest.mock('../services/quarantineService', () => ({
  blockSource: jest.fn().mockResolvedValue('acted'),
  quarantineAccount: jest.fn().mockResolvedValue('acted'),
  isKnownOwnAddress: jest.fn((ip: string) => mockOwn.has(ip)),
  isSourceBlocked: jest.fn((ip: string) => mockBlocked.has(ip)),
  rememberOwnAddress: jest.fn((ip: string) => { mockOwn.add(ip); }),
}));
jest.mock('../middleware/rateLimitShared', () => ({
  getVerifiedSessionUserId: (req: any) => req.headers['x-test-user'] ?? null,
  isTrustedServerRequest: (req: any) => req.headers['x-test-server'] === '1',
}));

import { accountWatch, SIGNED_FOR_ALL, SIGNED_FOR_SCRIPTS } from '../middleware/accountWatch';
import { useSignedVisitorIp, VISITOR_IP_HEADER } from '../lib/visitorIp';
import { blockSource, quarantineAccount } from '../services/quarantineService';

const SECRET = 'unit-test-shared-secret';
const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 'sec-fetch-site': 'same-origin' };
const SCRIPT = { 'user-agent': 'curl/8.0.0' };
const PROXY = '192.0.2.10';

function signed(ip: string, client: 'b' | 's'): Record<string, string> {
  const ts = String(Math.floor(Date.now() / 1000));
  const enc = Buffer.from(ip, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(`fas-visitor-ip:v1:${ts}:${enc}:${client}`).digest('base64url');
  return { [VISITOR_IP_HEADER]: `v1.${ts}.${enc}.${client}.${sig}` };
}

describe('accountWatch', () => {
  let server: http.Server;
  let base = '';
  const before = process.env.REVALIDATE_SECRET;

  beforeAll(async () => {
    process.env.REVALIDATE_SECRET = SECRET;
    const app = express();
    app.set('trust proxy', 2);
    app.use(useSignedVisitorIp);
    app.use(accountWatch);
    app.use((req, _res, next) => { if (req.headers['x-test-session']) (req as any).user = { id: req.headers['x-test-session'] }; next(); });
    app.use('/api/admin/open', (_req, res) => { res.json({}); });
    app.use('/api/admin', (_req, res) => { res.status(403).json({}); });
    app.use('/api/internal', (_req, res) => { res.status(401).json({}); });
    app.use('/api/items', (_req, res) => { res.status(404).json({}); });
    app.use('/api/old', (_req, res) => { res.locals.noRoute = true; res.status(404).json({}); });
    app.post('/api/auth/register', (_req, res) => { res.locals.heldSignup = true; res.status(201).json({ distrusted: res.locals.fromBlockedAddress }); });
    app.use('/api', (_req, res) => { res.json({}); });
    app.get('/health', (_req, res) => { res.json({}); });
    app.use((_req, res) => { res.locals.noRoute = true; res.status(404).json({}); });
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.REVALIDATE_SECRET; else process.env.REVALIDATE_SECRET = before;
    await new Promise((r) => server.close(r));
  });
  beforeEach(() => { jest.clearAllMocks(); mockOwn.clear(); mockBlocked.clear(); });

  const call = async (path: string, from: string, headers: Record<string, string>, method = 'GET') =>
    (await fetch(base + path, { method, headers: { 'x-forwarded-for': `${from}, 192.0.2.200`, ...headers } })).status;
  const probeAdmin = async (from: string, headers: Record<string, string>) => {
    for (const r of ['users', 'stats', 'invites', 'broadcast']) await call(`/api/admin/${r}`, from, headers);
    await new Promise((r) => setTimeout(r, 20));
  };

  it('acts on a signed-in script trying admin routes, and on its address', async () => {
    await probeAdmin('198.51.100.1', { ...SCRIPT, 'x-test-user': 'user-1' });
    expect(quarantineAccount).toHaveBeenCalledTimes(1);
    expect(quarantineAccount).toHaveBeenCalledWith('user-1', expect.objectContaining({ score: 100 }));
    expect(blockSource).toHaveBeenCalledWith('198.51.100.1', expect.anything());
  });

  it('through the site, judges the signed visitor address and never the proxy', async () => {
    await probeAdmin(PROXY, { ...SCRIPT, ...signed('198.51.100.2', 's') });
    expect(blockSource).toHaveBeenCalledTimes(1);
    expect(blockSource).toHaveBeenCalledWith('198.51.100.2', expect.anything());
    // The same proxy, unsigned this time: it is known now.
    await probeAdmin(PROXY, SCRIPT);
    expect(blockSource).toHaveBeenCalledTimes(1);
  });

  it('judges no address when a request came through the site on a path it does not sign', async () => {
    for (let i = 0; i < 12; i += 1) await call('/api/old/report', '192.0.2.99', { ...SCRIPT, 'x-vercel-id': 'test' });
    await new Promise((r) => setTimeout(r, 20));
    expect(blockSource).not.toHaveBeenCalled();
  });

  it('does not take a direct request for one from the site when the site would have signed it', async () => {
    await probeAdmin('198.51.100.20', { ...SCRIPT, 'x-vercel-id': 'test' });
    expect(blockSource).toHaveBeenCalledWith('198.51.100.20', expect.anything());
    for (let i = 0; i < 6; i += 1) await call('/api/Internal/some-job/', '198.51.100.24', { ...SCRIPT, 'x-vercel-id': 'test' });
    await new Promise((r) => setTimeout(r, 20));
    expect(blockSource).toHaveBeenCalledWith('198.51.100.24', expect.anything());
    mockOwn.add('192.0.2.98');
    await probeAdmin('192.0.2.98', { ...SCRIPT, 'x-vercel-id': 'test' });
    expect(blockSource).toHaveBeenCalledTimes(2);
  });

  it('knows the same signed paths as the site', () => {
    const site = fs.readFileSync(path.join(__dirname, '../../../frontend/middleware.ts'), 'utf8');
    for (const signedPaths of [SIGNED_FOR_ALL, SIGNED_FOR_SCRIPTS]) {
      expect(site).toContain(`source: '${signedPaths.source.replace(/^\^|\$$/g, '').replace(/\\\//g, '/')}'`);
    }
  });

  it('knows the account by its session, however the cookie was written', async () => {
    await probeAdmin(PROXY, { ...SCRIPT, 'x-test-session': 'user-5' });
    expect(quarantineAccount).toHaveBeenCalledWith('user-5', expect.anything());
  });

  it('watches a path that merely mentions a notice', async () => {
    mockBlocked.add('198.51.100.21');
    expect(await call('/api/sales/webhook', '198.51.100.21', SCRIPT)).toBe(403);
    expect(await call('/api/webhooks', '198.51.100.21', SCRIPT, 'POST')).toBe(403);
  });

  it('tells the sign-up form when a browser is on a blocked address', async () => {
    mockBlocked.add('198.51.100.22');
    const signUp = async (from: string) => (await fetch(`${base}/api/auth/register`, {
      method: 'POST', headers: { 'x-forwarded-for': `${from}, 192.0.2.200`, ...BROWSER },
    })).json();
    expect(await signUp('198.51.100.22')).toEqual({ distrusted: true });
    expect(await signUp('198.51.100.23')).toEqual({ distrusted: false });
  });

  it('leaves a person in a browser alone', async () => {
    await probeAdmin('198.51.100.3', { ...BROWSER, 'x-test-user': 'user-3' });
    expect(quarantineAccount).not.toHaveBeenCalled();
    expect(blockSource).not.toHaveBeenCalled();
  });

  it('acts on an address whose sign-ups keep being held', async () => {
    for (let i = 0; i < 2; i += 1) await call('/api/auth/register', PROXY, { ...SCRIPT, ...signed('198.51.100.4', 's') }, 'POST');
    await new Promise((r) => setTimeout(r, 20));
    expect(blockSource).toHaveBeenCalledWith('198.51.100.4', expect.objectContaining({ reasons: ['2 sign-ups held for review'] }));
  });

  it('acts on an address that keeps guessing at internal routes, whatever it calls itself', async () => {
    const headers = { 'user-agent': 'Mozilla/5.0 (compatible; SomeBot/2.1; +https://example.com/bot.html)', ...signed('198.51.100.9', 'b') };
    for (let i = 0; i < 6; i += 1) await call('/api/internal/some-job', PROXY, headers);
    await new Promise((r) => setTimeout(r, 20));
    expect(blockSource).toHaveBeenCalledWith('198.51.100.9', expect.objectContaining({ reasons: ['6 refused calls to internal routes'] }));
  });

  it('acts on a script that keeps asking for API addresses that do not exist, not for items that are gone', async () => {
    for (let i = 0; i < 12; i += 1) await call(`/api/items/${i}`, '198.51.100.10', SCRIPT);
    for (let i = 0; i < 12; i += 1) await call('/api/old/report', '198.51.100.11', BROWSER);
    for (let i = 0; i < 9; i += 1) await call('/api/old/report', '198.51.100.12', SCRIPT);
    await new Promise((r) => setTimeout(r, 20));
    expect(blockSource).not.toHaveBeenCalled();
    await call('/api/old/report', '198.51.100.12', SCRIPT);
    await new Promise((r) => setTimeout(r, 20));
    expect(blockSource).toHaveBeenCalledTimes(1);
    expect(blockSource).toHaveBeenCalledWith('198.51.100.12', expect.objectContaining({ score: 100 }));
  });

  it('refuses scripts from a blocked address and nobody else', async () => {
    mockBlocked.add('198.51.100.5');
    expect(await call('/api/sales', '198.51.100.5', SCRIPT)).toBe(403);
    expect(await call('/api/sales', PROXY, { ...SCRIPT, ...signed('198.51.100.5', 's') })).toBe(403);
    expect(await call('/api/sales', '198.51.100.5', BROWSER)).toBe(200);
    expect(await call('/api/sales', PROXY, { ...BROWSER, ...signed('198.51.100.5', 'b') })).toBe(200);
    expect(await call('/api/sales', '198.51.100.6', SCRIPT)).toBe(200);
    const bot = { 'user-agent': 'Mozilla/5.0 (compatible; SomeBot/2.1; +https://example.com/bot.html)' };
    expect(await call('/api/sales', '198.51.100.5', bot)).toBe(403);
    expect(await call('/api/sales', '198.51.100.6', bot)).toBe(200);
  });

  describe('addresses outside the API that do not exist', () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `/page-${'abcdefghijklmnop'[i]}`);
    const askFor = async (from: string, headers: (i: number) => Record<string, string>, n = 10) => {
      for (const [i, p] of names(n).entries()) await call(p, from, headers(i));
      await new Promise((r) => setTimeout(r, 20));
    };
    const oldBrowser = (i: number) => ({ 'user-agent': `Mozilla/5.0 (Windows NT 6.1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${60 + i}.0.0.0 Safari/537.36` });

    it('acts on an address that asks for many, under a new browser name each time', async () => {
      await askFor('198.51.100.30', oldBrowser, 9);
      expect(blockSource).not.toHaveBeenCalled();
      await call('/page-z', '198.51.100.30', BROWSER);
      await new Promise((r) => setTimeout(r, 20));
      expect(blockSource).toHaveBeenCalledWith('198.51.100.30', expect.objectContaining({ reasons: ["10 addresses outside the API that don't exist"] }));
    });

    it('is not put off by a header that says the request came through the site, which only passes on /api', async () => {
      await askFor('198.51.100.31', (i) => ({ ...oldBrowser(i), 'x-vercel-id': 'test' }));
      expect(blockSource).toHaveBeenCalledWith('198.51.100.31', expect.anything());
    });

    it('leaves search engines, link previewers and our own proxies alone', async () => {
      await askFor('198.51.100.32', () => ({ 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }), 16);
      await askFor('198.51.100.33', () => ({ 'user-agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' }), 16);
      mockOwn.add('192.0.2.97');
      await askFor('192.0.2.97', () => SCRIPT, 16);
      expect(blockSource).not.toHaveBeenCalled();
    });

    it('refuses them to a blocked address whatever browser it names, and people there keep the API', async () => {
      mockBlocked.add('198.51.100.34');
      expect(await call('/page-a', '198.51.100.34', BROWSER)).toBe(403);
      expect(await call('/page-a', '198.51.100.35', BROWSER)).toBe(404);
      expect(await call('/api/sales', '198.51.100.34', BROWSER)).toBe(200);
      expect(await call('/health', '198.51.100.34', BROWSER)).toBe(200);
      expect(await call('/favicon.ico', '198.51.100.34', BROWSER)).toBe(404);
    });
  });

  it('never watches or refuses payment notices, the extension, session renewal or our own server', async () => {
    mockBlocked.add('198.51.100.7');
    for (const path of ['/api/square/webhook', '/api/outreach/resend-webhook', '/api/extension/items', '/api/auth/refresh', '/api/ebay/account-deletion']) {
      expect(await call(path, '198.51.100.7', SCRIPT, 'POST')).toBe(200);
    }
    expect(await call('/api/sales', '198.51.100.7', { ...SCRIPT, 'x-test-server': '1' })).toBe(200);
  });

  it('remembers an address our own admin works from', async () => {
    await call('/api/admin/open', '198.51.100.8', BROWSER);
    await probeAdmin('198.51.100.8', SCRIPT);
    expect(blockSource).not.toHaveBeenCalled();
  });
});
