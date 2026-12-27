/**
 * Visitor address signed by the frontend (2026-12-27). Real express and express-rate-limit, behind the same two proxy
 * hops as production, so this shows the limit counting people and not the shared proxy.
 */
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { readSignedVisitorIp, useSignedVisitorIp, VISITOR_IP_HEADER } from '../lib/visitorIp';

const SECRET = 'unit-test-shared-secret';
const NOW = Date.UTC(2026, 11, 27, 19, 0, 0);

function header(ip: string, opts: { secret?: string; nowMs?: number } = {}): string {
  const ts = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
  const enc = Buffer.from(ip, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', opts.secret ?? SECRET).update(`fas-visitor-ip:v1:${ts}:${enc}`).digest('base64url');
  return `v1.${ts}.${enc}.${sig}`;
}

describe('readSignedVisitorIp', () => {
  it('accepts a fresh signed IPv4 or IPv6 address', () => {
    expect(readSignedVisitorIp(header('198.51.100.7', { nowMs: NOW }), SECRET, NOW)).toBe('198.51.100.7');
    expect(readSignedVisitorIp(header('2001:db8::7', { nowMs: NOW }), SECRET, NOW)).toBe('2001:db8::7');
  });

  it('matches the fixed value the frontend test also checks, so the two sides cannot drift apart', () => {
    const fixed = 'v1.1798398000.MTk4LjUxLjEwMC43.XrHunsqYLU3CDw0da1_GBalCwBKudthq6TXjPe-zEJE';
    expect(readSignedVisitorIp(fixed, SECRET, NOW)).toBe('198.51.100.7');
  });

  it('refuses a forged, altered, stale or malformed header, and everything when no secret is set', () => {
    const good = header('198.51.100.7', { nowMs: NOW });
    const [v, ts, , sig] = good.split('.');
    const otherIp = Buffer.from('203.0.113.1').toString('base64url');
    expect(readSignedVisitorIp(header('198.51.100.7', { nowMs: NOW, secret: 'wrong' }), SECRET, NOW)).toBeNull();
    expect(readSignedVisitorIp(`${v}.${ts}.${otherIp}.${sig}`, SECRET, NOW)).toBeNull();
    expect(readSignedVisitorIp(good, SECRET, NOW + 6 * 60 * 1000)).toBeNull();
    expect(readSignedVisitorIp(header('not-an-ip', { nowMs: NOW }), SECRET, NOW)).toBeNull();
    for (const junk of [undefined, '', 'v1', 'v1...', '198.51.100.7', ['a'], 'x'.repeat(400)]) {
      expect(readSignedVisitorIp(junk, SECRET, NOW)).toBeNull();
    }
    expect(readSignedVisitorIp(good, '', NOW)).toBeNull();
  });
});

describe('per-address limit behind the shared proxy', () => {
  let server: http.Server;
  let base = '';
  const before = process.env.REVALIDATE_SECRET;

  beforeAll(async () => {
    process.env.REVALIDATE_SECRET = SECRET;
    const app = express();
    app.set('trust proxy', 2);
    app.use(useSignedVisitorIp);
    app.get('/ip', (req, res) => { res.json({ ip: req.ip, leaked: req.headers[VISITOR_IP_HEADER] ?? null }); });
    app.post('/register', rateLimit({ windowMs: 60_000, max: 2, standardHeaders: false, legacyHeaders: false }), (_req, res) => { res.status(201).end(); });
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.REVALIDATE_SECRET; else process.env.REVALIDATE_SECRET = before;
    await new Promise((r) => server.close(r));
  });

  // What the app receives in production: "<caller as the platform saw it>, <its delivery network>"
  const via = (caller: string, signed?: string): Record<string, string> => ({
    'x-forwarded-for': `${caller}, 192.0.2.200`, ...(signed ? { [VISITOR_IP_HEADER]: signed } : {}),
  });
  const ip = async (h: Record<string, string>) => (await fetch(`${base}/ip`, { headers: h })).json();
  const register = async (h: Record<string, string>) => (await fetch(`${base}/register`, { method: 'POST', headers: h })).status;

  it('uses the signed visitor address, and otherwise the caller, never the delivery network', async () => {
    expect(await ip(via('192.0.2.10', header('198.51.100.7')))).toEqual({ ip: '198.51.100.7', leaked: null });
    expect(await ip(via('203.0.113.9'))).toEqual({ ip: '203.0.113.9', leaked: null });
    expect(await ip(via('203.0.113.9', 'v1.1.x.y'))).toEqual({ ip: '203.0.113.9', leaked: null });
  });

  it('a script cannot get a fresh allowance by moving between proxies, and does not use up a real visitor’s', async () => {
    const script = '198.51.100.50';
    expect(await register(via('192.0.2.10', header(script)))).toBe(201);
    expect(await register(via('192.0.2.11', header(script)))).toBe(201);
    expect(await register(via('192.0.2.12', header(script)))).toBe(429);
    expect(await register(via(script))).toBe(429); // straight to the API: same person, same count
    expect(await register(via('192.0.2.12', header('198.51.100.51')))).toBe(201);
  });
});
