/**
 * Visitor address signed by the frontend (2026-12-27). Real express and express-rate-limit, behind the same two proxy
 * hops as production, so this shows the limit counting people and not the shared proxy.
 */
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { isScriptedRequest, readSignedVisitor, useSignedVisitorIp, VISITOR_IP_HEADER } from '../lib/visitorIp';

const SECRET = 'unit-test-shared-secret';
const NOW = Date.UTC(2026, 11, 27, 19, 0, 0);

function header(ip: string, opts: { secret?: string; nowMs?: number; client?: string } = {}): string {
  const ts = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
  const enc = Buffer.from(ip, 'utf8').toString('base64url');
  const client = opts.client ?? 'b';
  const sig = crypto.createHmac('sha256', opts.secret ?? SECRET).update(`fas-visitor-ip:v1:${ts}:${enc}:${client}`).digest('base64url');
  return `v1.${ts}.${enc}.${client}.${sig}`;
}

describe('readSignedVisitor', () => {
  it('accepts a fresh signed IPv4 or IPv6 address', () => {
    expect(readSignedVisitor(header('198.51.100.7', { nowMs: NOW }), SECRET, NOW)).toEqual({ ip: '198.51.100.7', scripted: false });
    expect(readSignedVisitor(header('2001:db8::7', { nowMs: NOW, client: 's' }), SECRET, NOW)).toEqual({ ip: '2001:db8::7', scripted: true });
  });

  it('matches the fixed value the frontend test also checks, so the two sides cannot drift apart', () => {
    const fixed = 'v1.1798398000.MTk4LjUxLjEwMC43.b.HW3ZfiqospVhMbKZRT5ZkqBT3aZmuOdrTeJ30f8BCm8';
    expect(readSignedVisitor(fixed, SECRET, NOW)).toEqual({ ip: '198.51.100.7', scripted: false });
  });

  it('refuses a forged, altered, stale or malformed header, and everything when no secret is set', () => {
    const good = header('198.51.100.7', { nowMs: NOW });
    const [v, ts, enc, , sig] = good.split('.');
    const otherIp = Buffer.from('203.0.113.1').toString('base64url');
    expect(readSignedVisitor(header('198.51.100.7', { nowMs: NOW, secret: 'wrong' }), SECRET, NOW)).toBeNull();
    expect(readSignedVisitor(`${v}.${ts}.${otherIp}.b.${sig}`, SECRET, NOW)).toBeNull();
    expect(readSignedVisitor(`${v}.${ts}.${enc}.s.${sig}`, SECRET, NOW)).toBeNull();
    expect(readSignedVisitor(header('198.51.100.7', { nowMs: NOW, client: 'x' }), SECRET, NOW)).toBeNull();
    expect(readSignedVisitor(good, SECRET, NOW + 6 * 60 * 1000)).toBeNull();
    expect(readSignedVisitor(header('not-an-ip', { nowMs: NOW }), SECRET, NOW)).toBeNull();
    for (const junk of [undefined, '', 'v1', 'v1...', '198.51.100.7', ['a'], 'x'.repeat(400)]) {
      expect(readSignedVisitor(junk, SECRET, NOW)).toBeNull();
    }
    expect(readSignedVisitor(good, '', NOW)).toBeNull();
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
    app.get('/scripted', (req, res) => { res.json(isScriptedRequest(req)); });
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
    expect(await ip(via('203.0.113.9', 'v1.1.x.b.y'))).toEqual({ ip: '203.0.113.9', leaked: null });
  });

  it('believes the frontend about browser or script, and otherwise reads the request itself', async () => {
    const scripted = async (h: Record<string, string>) => (await fetch(`${base}/scripted`, { headers: h })).json();
    const old = { 'user-agent': 'Mozilla/5.0 (Windows NT 6.1) Gecko/20100101 Firefox/52.0' };
    expect(await scripted({ ...old, ...via('192.0.2.10', header('198.51.100.7', { client: 's' })) })).toBe(true);
    expect(await scripted({ 'user-agent': 'curl/8.0.0', ...via('192.0.2.10', header('198.51.100.7')) })).toBe(false);
    expect(await scripted({ 'user-agent': 'curl/8.0.0', ...via('198.51.100.7') })).toBe(true);
    expect(await scripted({ 'user-agent': 'curl/8.0.0', ...via('198.51.100.7', 'v1.1.x.b.y') })).toBe(true);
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
