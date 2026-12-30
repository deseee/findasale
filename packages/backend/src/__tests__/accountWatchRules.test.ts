/** What lib/accountWatch counts as suspicious, and that ordinary use stays well below the line. No database or clock. */
import {
  ACT_AT, cleanPath, countsForAccount, countsForSource, DAY_WINDOW_MS, isStrayAddress, scoreAccount, scoreAccountDay, scoreSource, scoreSourceDay, WINDOW_MS, type WatchEvent,
} from '../lib/accountWatch/rules';
import { WatchWindows } from '../lib/accountWatch/windows';

const event = (path: string, over: Partial<WatchEvent> = {}): WatchEvent => ({ at: 0, method: 'GET', path, status: 200, scripted: true, ...over });
const many = (n: number, make: (i: number) => WatchEvent) => Array.from({ length: n }, (_, i) => make(i));
const person = (path: string, over: Partial<WatchEvent> = {}) => event(path, { scripted: false, ...over });

describe('an account', () => {
  it('is acted on when a script tries several admin routes', () => {
    const events = ['users', 'stats', 'invites', 'broadcast'].map((r) => event(`/api/admin/${r}`, { status: 403 }));
    expect(scoreAccount(events).score).toBeGreaterThanOrEqual(ACT_AT);
    expect(scoreAccount(events.slice(0, 2)).score).toBeLessThan(ACT_AT);
  });

  it('is acted on for two admin routes on top of a run of scripted requests', () => {
    const events = [...many(20, (i) => event(`/api/route${i}`)), event('/api/admin/users', { status: 403 }), event('/api/admin/stats', { status: 403 })];
    expect(scoreAccount(events).score).toBeGreaterThanOrEqual(ACT_AT);
  });

  it('counts one route once, whatever id is in it', () => {
    const events = many(30, (i) => event(`/api/admin/users/${i}/role`, { method: 'PATCH', status: 403 }));
    expect(scoreAccount(events).reasons.some((r) => r.includes('admin'))).toBe(false);
    expect(scoreAccount(events).score).toBeLessThan(ACT_AT);
  });

  it('is never acted on for volume alone, in case something strips the headers a browser sends', () => {
    expect(scoreAccount(many(300, (i) => event(`/api/route${i}`))).score).toBeLessThan(ACT_AT);
  });

  it('is left alone for ordinary browser use, a stray admin page and mistyped passwords', () => {
    expect(scoreAccount([
      ...many(200, (i) => person(`/api/items/route${i}`)),
      ...many(5, (i) => person(`/api/admin/page${i}`, { status: 403 })),
    ]).score).toBe(0);
    expect(countsForAccount(person('/api/items'))).toBe(false);
  });

  it('is acted on for going through admin routes or addresses that do not exist, even as a browser', () => {
    expect(scoreAccount(many(12, (i) => person(`/api/admin/page${i}x`, { status: 403 }))).score).toBeGreaterThanOrEqual(ACT_AT);
    const missing = (i: number) => person(`/api/old/route${i}x`, { status: 404, noRoute: true });
    expect(countsForAccount(missing(1))).toBe(true);
    expect(scoreAccount(many(20, missing)).score).toBeGreaterThanOrEqual(ACT_AT);
    // A page left open across an update, asking for the same one all day.
    expect(scoreAccount(many(300, () => missing(1))).score).toBe(0);
  });

  it('gets no benefit of the doubt for looking like a browser from a blocked address', () => {
    const events = many(4, (i) => person(`/api/admin/page${i}x`, { status: 403 }));
    expect(scoreAccount(events).score).toBe(0);
    expect(scoreAccount(events.map((e) => ({ ...e, distrusted: true }))).score).toBeGreaterThanOrEqual(ACT_AT);
  });
});

describe('an address', () => {
  it('is acted on when a script tries a suspended account and then other sign-ins', () => {
    const signIn = (status: number, scripted = true) => event('/api/auth/login', { method: 'POST', status, scripted });
    expect(scoreSource([signIn(403), signIn(400), signIn(400)]).score).toBeGreaterThanOrEqual(ACT_AT);
    expect(scoreSource([signIn(400), signIn(400), signIn(400), signIn(400)]).score).toBeLessThan(ACT_AT);
    expect(scoreSource([signIn(403, false), signIn(403, false), signIn(400, false)]).score).toBe(0);
  });

  it('is acted on for admin routes, server files, a run of refused sign-ups or two held ones', () => {
    for (const events of [
      many(4, (i) => event(`/api/admin/route${i}x`, { status: 401 })),
      ['/.env', '/.git/config', '/wp-login.php'].map((p) => event(p, { status: 404, scripted: false })),
      many(15, () => event('/api/auth/register', { method: 'POST', status: 429 })),
      many(2, () => event('/api/auth/register', { method: 'POST', status: 201, heldSignup: true })),
      many(6, () => event('/api/internal/some-job', { status: 401, scripted: false })),
      many(10, () => event('/api/some-old-route', { status: 404, noRoute: true })),
    ]) {
      expect(events.every(countsForSource)).toBe(true);
      expect(scoreSource(events).score).toBeGreaterThanOrEqual(ACT_AT);
    }
  });

  describe('asking for addresses outside the API that do not exist', () => {
    const WORDS = ['admin', 'login', 'backup', 'config', 'console', 'portal', 'manager', 'old', 'test', 'shop', 'store', 'panel'];
    const stray = (i: number, over: Partial<WatchEvent> = {}) => person(`/${WORDS[i % 12]}${i >= 12 ? `/${WORDS[Math.floor(i / 12)]}` : ''}`, { status: 404, noRoute: true, ...over });

    it('is acted on for ten different ones, as a browser, a script or both by turns', () => {
      for (const scripted of [() => false, () => true, (i: number) => i % 2 === 0]) {
        const events = many(10, (i) => stray(i, { scripted: scripted(i) }));
        expect(events.every(countsForSource)).toBe(true);
        expect(scoreSource(events).score).toBeGreaterThanOrEqual(ACT_AT);
        expect(scoreSource(events.slice(0, 9)).score).toBeLessThan(ACT_AT);
      }
      expect(countsForAccount(stray(1))).toBe(false); // nobody signs in there, so an account is never judged by it
    });

    it('is left alone for one old address over and over, whatever number is in it', () => {
      expect(scoreSource(many(300, () => stray(1))).score).toBe(0);
      expect(scoreSource(many(60, (i) => person(`/sales/${i}`, { status: 404, noRoute: true }))).score).toBe(0);
    });

    it('is left alone for what the server does answer, and what browsers and phones ask of any host by themselves', () => {
      for (const path of ['/', '/health', '/health/ready', '/socket.io', '/favicon.ico', '/apple-touch-icon-120x120-precomposed.png', '/robots.txt',
        '/sitemap.xml', '/sitemap-0.xml', '/.well-known/apple-app-site-association', '/site.webmanifest', '/manifest.json', '/ads.txt', '/sw.js', '/api', '/api/x']) {
        expect([path, isStrayAddress(path)]).toEqual([path, false]);
      }
      for (const path of ['/admin', '/wp-content/x.php', '/sales/abc', '/apiary', '/healthz']) expect([path, isStrayAddress(path)]).toEqual([path, true]);
    });

    it('does not count a search engine or link previewer following old links, unless it is something else in between', () => {
      const engine = many(40, (i) => stray(i, { scripted: true, knownFetcher: true }));
      expect(scoreSource(engine).score).toBe(0);
      expect(scoreSourceDay(engine).score).toBe(0);
      expect(scoreSource([...engine.slice(0, 7), ...many(3, (i) => stray(20 + i))]).score).toBeGreaterThanOrEqual(ACT_AT);
    });
  });

  it('is judged by the route, however its name is written', () => {
    expect(cleanPath('/API/Admin/Users/?a=1')).toBe('/api/admin/users');
  });

  it('is left alone for a person who keeps mistyping a password, and for a crawler', () => {
    expect(scoreSource(many(40, () => person('/api/auth/login', { method: 'POST', status: 400 }))).score).toBe(0);
    for (const e of [event('/api/sales'), event('/api/sales/by-city/redford-twp-mi'), event('/api/items/abc', { status: 404 }), event('/api/sales/sitemap')]) {
      expect(countsForSource(e)).toBe(false);
    }
  });
});

describe('a day', () => {
  const overDay = (score: (e: WatchEvent[]) => { score: number }, events: WatchEvent[]) => {
    const w = new WatchWindows(score as any, DAY_WINDOW_MS);
    return Math.max(...events.map((e, i) => w.add('a', { ...e, at: i * 2 * WINDOW_MS }).score));
  };

  it('adds up what is done too slowly for ten minutes to show', () => {
    const admin = many(4, (i) => event(`/api/admin/route${i}x`, { status: 403 }));
    expect(overDay(scoreAccountDay, admin)).toBeGreaterThanOrEqual(ACT_AT);
    for (const events of [
      admin,
      many(12, () => event('/api/internal/some-job', { status: 401 })),
      many(3, () => event('/api/auth/register', { method: 'POST', status: 201, heldSignup: true })),
      many(15, (i) => event(`/api/old/route${i}x`, { status: 404, noRoute: true })),
      many(20, (i) => person(`/old/page${i}x`, { status: 404, noRoute: true })),
    ]) expect(overDay(scoreSourceDay, events)).toBeGreaterThanOrEqual(ACT_AT);
  });

  it('does not add up ordinary slips', () => {
    expect(overDay(scoreSourceDay, [
      ...many(20, () => event('/api/auth/login', { method: 'POST', status: 400 })),
      ...many(30, () => event('/api/old/route', { status: 404, noRoute: true })),
      ...many(12, (i) => person(`/old/page${i}x`, { status: 404, noRoute: true })),
      event('/.env', { status: 404 }), event('/api/internal/some-job', { status: 401 }), event('/api/admin/users', { status: 401 }),
    ])).toBe(0);
  });
});

describe('WatchWindows', () => {
  it('forgets what is older than the window and keeps subjects apart', () => {
    const w = new WatchWindows(scoreSource);
    const probe = (i: number, at: number) => event(`/api/admin/route${i}x`, { status: 403, at });
    [0, 1, 2].forEach((i) => w.add('a', probe(i, i)));
    expect(w.add('b', probe(3, 3)).score).toBe(0);
    expect(w.add('a', probe(3, WINDOW_MS + 5)).score).toBe(0);
    expect(w.size).toBe(2);
  });

  it('stays bounded however many subjects turn up', () => {
    const w = new WatchWindows(scoreSource);
    for (let i = 0; i < 5000; i += 1) w.add(`s${i}`, event('/.env', { at: i }));
    expect(w.size).toBe(4000);
  });
});
