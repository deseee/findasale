/**
 * accountWatch/rules.ts: what counts as suspicious, as plain functions with no database, clock or network.
 *
 * Two subjects are scored over the last ten minutes: a signed-in ACCOUNT, and a SOURCE (one visitor's own address). The
 * few things nobody does by accident are also added up over a day, so doing them slowly comes to the same.
 * 100 points means act. What acting means is in services/quarantineService.ts.
 *
 * The weights are set so that no single everyday thing reaches 100: a person who mistypes a password ten times, opens
 * an admin page by mistake, or clicks through the whole app in a browser stays far below it. Volume alone never reaches
 * it either, in case something on the way strips the headers a real browser sends: it takes refusals as well.
 */
export const WINDOW_MS = 10 * 60 * 1000;
export const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const ACT_AT = 100;

export interface WatchEvent {
  at: number;
  method: string;
  path: string;
  status: number;
  /** No current browser sent this request (lib/signupClient.ts), or it calls itself a bot. */
  scripted: boolean;
  /** It looks like a browser, but comes from an address that is blocked: its word for that is not taken. */
  distrusted?: boolean;
  /** The sign-up this request made was held for review (authController.register). */
  heldSignup?: boolean;
  /** No route here has this address (the catch-all 404 in index.ts), as opposed to a sale or item that is gone. */
  noRoute?: boolean;
  /** It names itself as a search engine or a link previewer (middleware/accountWatch.ts). Only a name, so never proof. */
  knownFetcher?: boolean;
}

export interface Verdict {
  score: number;
  reasons: string[];
}

const ADMIN_PATH = /^\/api\/(admin|disputes\/admin)(\/|$)/;
const SIGN_IN_PATH = /^\/api\/auth\/(register|login|oauth|forgot-password|reset-password|verify-email|resend-verification|passkey\/authenticate\/\w+)$/;
const SERVER_FILE_PATH = /(^|\/)(\.env[\w.-]*|\.git(\/|$)|\.aws|\.ssh|\.htpasswd|wp-login\.php|wp-admin|xmlrpc\.php|phpmyadmin|phpinfo|actuator|vendor\/phpunit)/i;
const ID_SEGMENT = /^(c[a-z0-9]{20,}|\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[\w-]{24,})$/i;

export const isRefusal = (status: number): boolean => status === 400 || status === 401 || status === 403 || status === 404 || status === 429;

/** Lower case, because routes answer in any case. */
export const cleanPath = (raw: string): string => (raw || '').split('?')[0].replace(/\/+$/, '').toLowerCase() || '/';

/** The path with ids taken out, so /api/items/<id> is one route however many items are opened. */
export const routeOf = (path: string): string => path.split('/').map((s) => (ID_SEGMENT.test(s) ? ':id' : s)).join('/');

export const isAdminRefusal = (e: Pick<WatchEvent, 'path' | 'status'>): boolean =>
  ADMIN_PATH.test(e.path) && (e.status === 401 || e.status === 403);

/** Internal routes are for our own jobs, which hold a key, so whoever is refused there is guessing. */
export const isInternalRefusal = (e: Pick<WatchEvent, 'path' | 'status'>): boolean =>
  e.path.startsWith('/api/internal/') && (e.status === 401 || e.status === 403);

/** An API address this server doesn't have. A page left open across an update asks for one or two of them, over and over. */
const isUnknownRoute = (e: WatchEvent): boolean => Boolean(e.noRoute) && e.path.startsWith('/api/');

// This server answers nothing outside /api except these; the pages are on another host.
const SERVED_OUTSIDE_API = /^\/($|health(\/ready)?$|socket\.io(\/|$))/;
// Browsers, phones and search engines ask any host for these by themselves.
const ASKED_OF_ANY_HOST = /^\/(\.well-known\/.*|(favicon|apple-touch-icon|android-chrome|mstile)[\w.-]*|(robots|ads|app-ads|humans|security|llms(-full)?)\.txt|[\w-]*sitemap[\w./-]*|(site\.web)?manifest(\.json)?|browserconfig\.xml|(sw|service-worker)\.js|apple-app-site-association|crossdomain\.xml|feed|rss(\.xml)?|atom\.xml)$/;

/** An address outside /api that nothing sends a person to: our own site, apps and mails only ever use /api here. */
export const isStrayAddress = (path: string): boolean =>
  !/^\/api(\/|$)/.test(path) && !SERVED_OUTSIDE_API.test(path) && !ASKED_OF_ANY_HOST.test(path);
const isUnknownPage = (e: WatchEvent): boolean => Boolean(e.noRoute) && isStrayAddress(e.path);

export const isServerFileRequest = (e: Pick<WatchEvent, 'path'>): boolean => SERVER_FILE_PATH.test(e.path);

/** Signing in to a suspended account is the only thing /login answers 403 to. */
const isSuspendedSignIn = (e: WatchEvent): boolean => e.scripted && e.path === '/api/auth/login' && e.status === 403;

const isSignInRefusal = (e: WatchEvent): boolean => e.method === 'POST' && SIGN_IN_PATH.test(e.path) && isRefusal(e.status);

/** Which requests are remembered. Everything else, so nearly all traffic, is dropped at once. */
export const countsForAccount = (e: WatchEvent): boolean => e.scripted || isAdminRefusal(e) || isUnknownRoute(e);
export const countsForSource = (e: WatchEvent): boolean =>
  Boolean(e.heldSignup) || (e.scripted && isAdminRefusal(e)) || isInternalRefusal(e) || isServerFileRequest(e) || isSignInRefusal(e) || isUnknownRoute(e) || isUnknownPage(e);

/** Which of those are also remembered for a day. */
export const countsForAccountDay = isAdminRefusal;
export const countsForSourceDay = countsForSource;

const distinct = (events: WatchEvent[], key: (e: WatchEvent) => string): number => new Set(events.map(key)).size;

type Rule = [number, string];

function verdict(rules: Rule[]): Verdict {
  const hit = rules.filter(([points]) => points > 0);
  return { score: hit.reduce((sum, [points]) => sum + points, 0), reasons: hit.map(([, reason]) => reason) };
}

const tier = (n: number, steps: Array<[number, number]>): number => steps.reduce((best, [min, points]) => (n >= min ? points : best), 0);

/** Routes, not requests: a page that keeps asking for the same thing counts once. */
const routes = (events: WatchEvent[]): number => distinct(events, (e) => routeOf(e.path));
const byScript = (e: WatchEvent): boolean => e.scripted || Boolean(e.distrusted);

/**
 * How many different unknown addresses outside /api one source asked for, whatever browser it named each time. A search
 * engine or link previewer following old links names itself every time and is not counted; one that is something else in
 * between is counted in full.
 */
function unknownPages(events: WatchEvent[]): number {
  const pages = events.filter(isUnknownPage);
  return routes(pages.filter((e) => !e.knownFetcher)) >= 3 ? routes(pages) : 0;
}

function adminRules(events: WatchEvent[]): Rule[] {
  const refused = events.filter(isAdminRefusal);
  const script = routes(refused.filter(byScript));
  const browser = routes(refused.filter((e) => !byScript(e)));
  return [
    [tier(script, [[2, 60], [4, 100]]), `${script} admin routes refused to a script`],
    [tier(browser, [[6, 60], [12, 100]]), `${browser} admin routes refused in a browser`],
  ];
}

export function scoreAccount(events: WatchEvent[]): Verdict {
  const scripted = events.filter((e) => e.scripted);
  const scriptedRoutes = distinct(scripted, (e) => `${e.method} ${routeOf(e.path)}`);
  const refusedPaths = distinct(scripted.filter((e) => isRefusal(e.status)), (e) => e.path);
  const unknown = routes(events.filter((e) => !e.scripted && isUnknownRoute(e)));
  return verdict([
    ...adminRules(events),
    [tier(scripted.length, [[5, 20], [20, 40]]), `${scripted.length} scripted requests in a session`],
    [tier(scriptedRoutes, [[12, 30]]), `${scriptedRoutes} different routes tried by a script`],
    [tier(refusedPaths, [[10, 30]]), `${refusedPaths} refused addresses tried by a script`],
    [tier(unknown, [[10, 60], [20, 100]]), `${unknown} API addresses that don't exist asked for in a browser`],
  ]);
}

export const scoreAccountDay = (events: WatchEvent[]): Verdict => verdict(adminRules(events));

export function scoreSource(events: WatchEvent[]): Verdict {
  const admin = routes(events.filter((e) => e.scripted && isAdminRefusal(e)));
  const internal = events.filter(isInternalRefusal).length;
  const serverFiles = distinct(events.filter(isServerFileRequest), (e) => e.path);
  const signIns = events.filter(isSignInRefusal);
  const signIn = signIns.filter((e) => e.scripted).length;
  const suspended = events.filter(isSuspendedSignIn).length;
  const unknown = events.filter((e) => e.scripted && isUnknownRoute(e)).length;
  const unknownRoutes = routes(events.filter((e) => !e.scripted && isUnknownRoute(e)));
  const pages = unknownPages(events);
  const held = events.filter((e) => e.heldSignup).length;
  return verdict([
    [tier(admin, [[2, 50], [4, 100]]), `${admin} admin routes refused to a script`],
    [tier(internal, [[3, 60], [6, 100]]), `${internal} refused calls to internal routes`],
    [tier(serverFiles, [[1, 40], [3, 100]]), `${serverFiles} server files asked for`],
    [tier(signIn, [[3, 40], [8, 60], [15, 100]]), `${signIn} refused sign-ups or sign-ins by a script`],
    [tier(signIns.length - signIn, [[60, 60], [100, 100]]), `${signIns.length - signIn} refused sign-ups or sign-ins in a browser`],
    [tier(suspended, [[1, 60], [2, 100]]), `${suspended} sign-ins to a suspended account by a script`],
    [tier(unknown, [[5, 50], [10, 100]]), `${unknown} requests by a script for API addresses that don't exist`],
    [tier(unknownRoutes, [[10, 60], [20, 100]]), `${unknownRoutes} API addresses that don't exist asked for in a browser`],
    [tier(pages, [[6, 50], [10, 100]]), `${pages} addresses outside the API that don't exist`],
    [tier(held, [[1, 50], [2, 100]]), `${held} sign-ups held for review`],
  ]);
}

/** A day's worth. Each limit stands alone here, because small unrelated things do add up behind a shared address. */
export function scoreSourceDay(events: WatchEvent[]): Verdict {
  const admin = routes(events.filter((e) => e.scripted && isAdminRefusal(e)));
  const internal = events.filter(isInternalRefusal).length;
  const serverFiles = distinct(events.filter(isServerFileRequest), (e) => e.path);
  const signIn = events.filter((e) => e.scripted && isSignInRefusal(e)).length;
  const suspended = events.filter(isSuspendedSignIn).length;
  const unknown = routes(events.filter((e) => e.scripted && isUnknownRoute(e))); // routes: a crawler may keep asking for one
  const pages = unknownPages(events);
  const held = events.filter((e) => e.heldSignup).length;
  return verdict([
    [tier(admin, [[4, 100]]), `${admin} admin routes refused to a script in a day`],
    [tier(internal, [[12, 100]]), `${internal} refused calls to internal routes in a day`],
    [tier(serverFiles, [[4, 100]]), `${serverFiles} server files asked for in a day`],
    [tier(signIn, [[40, 100]]), `${signIn} refused sign-ups or sign-ins by a script in a day`],
    [tier(suspended, [[4, 100]]), `${suspended} sign-ins to a suspended account by a script in a day`],
    [tier(unknown, [[15, 100]]), `${unknown} API addresses that don't exist asked for by a script in a day`],
    [tier(pages, [[20, 100]]), `${pages} addresses outside the API that don't exist in a day`],
    [tier(held, [[3, 100]]), `${held} sign-ups held for review in a day`],
  ]);
}
