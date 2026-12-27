/** What lib/accountWatch counts as suspicious, and that ordinary use stays well below the line. No database or clock. */
import { ACT_AT, cleanPath, countsForAccount, countsForSource, scoreAccount, scoreSource, WINDOW_MS, type WatchEvent } from '../lib/accountWatch/rules';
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
      ...many(9, (i) => person(`/api/admin/page${i}`, { status: 403 })),
    ]).score).toBe(0);
    expect(countsForAccount(person('/api/items'))).toBe(false);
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
