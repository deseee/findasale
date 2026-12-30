/**
 * Who gets how many requests: crawlers have a high limit instead of none (middleware/globalLimitPolicy.ts), address
 * lookups have a limiter of their own, eBay lookups are made for signed-in people only, and the MCP server counts the
 * same number of proxies as the backend.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn() } } }));
const mockOptions: any[] = [];
jest.mock('express-rate-limit', () => ({
  __esModule: true,
  default: (options: any) => { const limiter = Object.assign((_q: unknown, _r: unknown, n: () => void) => n(), { options }); mockOptions.push(options); return limiter; },
}));
jest.mock('../middleware/rateLimitShared', () => ({
  createRateLimitStore: (prefix: string) => ({ prefix }),
  createBurstAlerter: () => () => undefined,
  getVerifiedSessionUserId: (req: any) => req.userId ?? null,
  isTrustedServerRequest: (req: any) => req.headers['x-test-server'] === '1',
}));

import { globalLimitKey, globalLimitMax, ANONYMOUS_LIMIT, CRAWLER_LIMIT, SESSION_LIMIT } from '../middleware/globalLimitPolicy';
import { geocodeLimiter, searchLimiter } from '../middleware/rateLimiter';

const read = (...path: string[]) => readFileSync(join(__dirname, '..', ...path), 'utf8');
const req = (over: Record<string, unknown> = {}): any => ({ method: 'GET', ip: '198.51.100.7', headers: { 'user-agent': 'Mozilla/5.0' }, ...over });
const BOT = { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } };

describe('app-wide limit', () => {
  it('gives visitors, crawlers and members their own allowance and counter', () => {
    expect([globalLimitMax(req()), globalLimitKey(req())]).toEqual([ANONYMOUS_LIMIT, '198.51.100.7']);
    expect([globalLimitMax(req(BOT)), globalLimitKey(req(BOT))]).toEqual([CRAWLER_LIMIT, 'crawler:198.51.100.7']);
    expect([globalLimitMax(req({ ...BOT, userId: 'u1' })), globalLimitKey(req({ userId: 'u1' }))]).toEqual([SESSION_LIMIT, 'u1']);
    expect(CRAWLER_LIMIT).toBeGreaterThan(ANONYMOUS_LIMIT);
    expect(Number.isFinite(CRAWLER_LIMIT)).toBe(true);
  });

  it('gives the crawler allowance to page reads only', () => {
    expect(globalLimitMax(req({ ...BOT, method: 'POST' }))).toBe(ANONYMOUS_LIMIT);
    expect(globalLimitKey(req({ ...BOT, method: 'POST' }))).toBe('198.51.100.7');
  });

  it('is what index.ts uses, with no crawler exemption left', () => {
    const src = read('index.ts');
    expect(src).toContain('keyGenerator: globalLimitKey,');
    expect(src).toContain('max: globalLimitMax,');
    expect(src).not.toContain('detectCrawler(');
  });
});

describe('address lookups', () => {
  it('have a limiter of their own, per member or per address, on every geocode route', () => {
    const options = (geocodeLimiter as any).options;
    expect(options.max).toBe(200);
    expect(options.store).toEqual({ prefix: 'rl:geocode:' });
    expect(options.keyGenerator(req({ userId: 'u1' }))).toBe('u1');
    expect(options.keyGenerator(req())).toBe('198.51.100.7');
    const routes = read('routes', 'geocode.ts');
    expect(routes.indexOf('router.use(geocodeLimiter)')).toBeGreaterThan(-1);
    expect(routes.indexOf('router.use(geocodeLimiter)')).toBeLessThan(routes.indexOf('router.get('));
  });
});

describe('searches', () => {
  it('are limited per visitor, but not the pages our own site builds from one address', () => {
    const { max, skip } = (searchLimiter as any).options;
    expect(max).toBe(50);
    expect(skip(req())).toBe(false);
    expect(skip(req({ headers: { 'x-test-server': '1' } }))).toBe(true);
  });
});

describe('proxy hops', () => {
  it('are counted the same way by the backend and the MCP server', () => {
    const setting = "app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 2);";
    expect(read('index.ts')).toContain(setting);
    expect(readFileSync(join(__dirname, '..', '..', '..', 'mcp-server', 'src', 'index.ts'), 'utf8')).toContain(setting);
  });
});
