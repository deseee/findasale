/**
 * middleware/accountWatch behind the same two proxy hops as production: whose address is judged, what is refused, and
 * what is never watched. The quarantine itself is mocked here and tested in quarantineService.test.ts.
 */
import crypto from 'crypto';
import http from 'http';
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

import { accountWatch } from '../middleware/accountWatch';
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
    app.use('/api/admin/open', (_req, res) => { res.json({}); });
    app.use('/api/admin', (_req, res) => { res.status(403).json({}); });
    app.use('/api/internal', (_req, res) => { res.status(401).json({}); });
    app.use('/api/items', (_req, res) => { res.status(404).json({}); });
    app.use('/api/old', (_req, res) => { res.locals.noRoute = true; res.status(404).json({}); });
    app.post('/api/auth/register', (_req, res) => { res.locals.heldSignup = true; res.status(201).json({}); });
    app.use((_req, res) => { res.json({}); });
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

  it('judges no address when a request came through the site unsigned, even from a proxy it has not seen', async () => {
    await probeAdmin('192.0.2.99', { ...SCRIPT, 'x-vercel-id': 'test', 'x-test-user': 'user-2' });
    expect(blockSource).not.toHaveBeenCalled();
    expect(quarantineAccount).toHaveBeenCalledTimes(1);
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

  it('never watches or refuses payment notices, the extension, session renewal or our own server', async () => {
    mockBlocked.add('198.51.100.7');
    for (const path of ['/api/square/webhook', '/api/webhooks/square', '/api/extension/items', '/api/auth/refresh', '/api/ebay/account-deletion']) {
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
