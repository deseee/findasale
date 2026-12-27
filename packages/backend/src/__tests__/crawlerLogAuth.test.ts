/**
 * POST /api/crawler-log auth (utils/crawlerLogAuth.ts), including the contract with the token the
 * frontend middleware actually generates (packages/frontend/lib/crawlerLog.ts, Web Crypto).
 */
import { webcrypto } from 'crypto';
import { isCrawlerLogAuthorized } from '../utils/crawlerLogAuth';
import { crawlerLogToken } from '../../../frontend/lib/crawlerLog';

if (!(globalThis as any).crypto?.subtle) (globalThis as any).crypto = webcrypto;

const SECRET = 'test-revalidate-secret';
const KEY = 'test-scraper-key';
const saved = { secret: process.env.REVALIDATE_SECRET, key: process.env.INTERNAL_SCRAPER_KEY };
const req = (headers: Record<string, string>) => ({ headers });

beforeEach(() => {
  process.env.REVALIDATE_SECRET = SECRET;
  process.env.INTERNAL_SCRAPER_KEY = KEY;
});
afterAll(() => {
  if (saved.secret === undefined) delete process.env.REVALIDATE_SECRET;
  else process.env.REVALIDATE_SECRET = saved.secret;
  if (saved.key === undefined) delete process.env.INTERNAL_SCRAPER_KEY;
  else process.env.INTERNAL_SCRAPER_KEY = saved.key;
});

describe('isCrawlerLogAuthorized', () => {
  it('accepts the token the frontend generates', async () => {
    expect(isCrawlerLogAuthorized(req({ 'x-crawler-log-token': await crawlerLogToken(SECRET) }))).toBe(true);
  });

  it('still accepts x-scraper-key', () => {
    expect(isCrawlerLogAuthorized(req({ 'x-scraper-key': KEY }))).toBe(true);
  });

  it('rejects wrong, empty and missing credentials, and the raw secret', async () => {
    expect(isCrawlerLogAuthorized(req({}))).toBe(false);
    expect(isCrawlerLogAuthorized(req({ 'x-scraper-key': '' }))).toBe(false);
    expect(isCrawlerLogAuthorized(req({ 'x-crawler-log-token': SECRET }))).toBe(false);
    expect(isCrawlerLogAuthorized(req({ 'x-crawler-log-token': await crawlerLogToken('other') }))).toBe(false);
  });

  it('fails closed when the secrets are unset', async () => {
    const token = await crawlerLogToken(SECRET);
    delete process.env.REVALIDATE_SECRET;
    delete process.env.INTERNAL_SCRAPER_KEY;
    expect(isCrawlerLogAuthorized(req({ 'x-crawler-log-token': token }))).toBe(false);
    expect(isCrawlerLogAuthorized(req({ 'x-scraper-key': '' }))).toBe(false);
  });
});
