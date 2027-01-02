/**
 * loginArrival: where /login sends a visitor who arrives already signed in.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ARRIVAL_LOOP_WINDOW_MS, accessDeniedPath, isArrivalLoop, loginPath, pageToTryAgain, setSigningOut, signedInArrivalTarget } from '../loginArrival';

const shopper = { role: 'USER', roles: ['USER'] };
const organizer = { role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] };
const admin = { role: 'ADMIN', roles: ['ADMIN'] };

test('a signed-out visitor stays on the form', () => {
  assert.equal(signedInArrivalTarget(null, { redirect: '/shopper/bids' }), null);
});

test('with no hints, organizers go to the dashboard and everyone else goes home', () => {
  assert.equal(signedInArrivalTarget(organizer, {}), '/organizer/dashboard');
  assert.equal(signedInArrivalTarget({ role: 'USER', roles: ['ORGANIZER'] }, {}), '/organizer/dashboard');
  assert.equal(signedInArrivalTarget(shopper, {}), '/');
  assert.equal(signedInArrivalTarget({ role: 'USER' }, {}), '/');
});

test('an invite wins over a redirect and is encoded', () => {
  assert.equal(signedInArrivalTarget(shopper, { inviteToken: 'a b&c', redirect: '/shopper/bids' }), '/join?token=a%20b%26c');
});

test('a safe redirect is kept whole', () => {
  assert.equal(signedInArrivalTarget(shopper, { redirect: '/shopper/crews?tab=browse#new' }), '/shopper/crews?tab=browse#new');
  assert.equal(signedInArrivalTarget(shopper, { redirect: ['/items/abc', '/x'] }), '/items/abc');
  assert.equal(signedInArrivalTarget(organizer, { redirect: '/organizer/workspace' }), '/organizer/workspace');
  assert.equal(signedInArrivalTarget(admin, { redirect: '/admin/creators' }), '/admin/creators');
});

test('off-site redirects fall back to the role default', () => {
  for (const redirect of ['https://evil.example', '//evil.example', '/\\evil.example', 'javascript:alert(1)']) {
    assert.equal(signedInArrivalTarget(shopper, { redirect }), '/');
  }
});

test('nobody is bounced back to a page they lack the role for', () => {
  for (const redirect of ['/organizer/add-items', '/organizer', '/organizer?x=1', '/%6Frganizer/dashboard', '/x/../organizer/dashboard', '/organizer/posters', '/organizer/pos/x', '/organizer/members', '/organizer/bulk-lots/abc', '/admin', '/admin/creators']) {
    assert.equal(signedInArrivalTarget(shopper, { redirect }), '/', redirect);
  }
  assert.equal(signedInArrivalTarget(organizer, { redirect: '/admin' }), '/organizer/dashboard');
  assert.equal(signedInArrivalTarget(admin, { redirect: '/organizer/settings' }), '/');
});

// Every page in OPEN_ORGANIZER_PAGES, with the file whose guard has to agree.
const TEAM_PAGES: Record<string, string> = {
  '/organizer/pos?saleId=s1&action=add-misc': 'pos.tsx',
  '/organizer/workspace': 'workspace.tsx',
  '/organizer/markdown-retag/': 'markdown-retag.tsx',
  '/organizer/bulk-lots/s1/holds': 'bulk-lots/[saleId]/holds.tsx',
  '/organizer/hubs/h1/cart': 'hubs/[hubId]/cart.tsx',
  '/organizer/hubs/h1/cashiers': 'hubs/[hubId]/cashiers.tsx',
  '/organizer/hubs/h1/vendor-booths': 'hubs/[hubId]/vendor-booths.tsx',
  '/organizer/storefront/maple-co': 'storefront/[slug].tsx',
};

test('a team member returns to the organizer pages that open without the ORGANIZER role', () => {
  for (const redirect of Object.keys(TEAM_PAGES)) {
    assert.equal(signedInArrivalTarget(shopper, { redirect }), redirect);
    assert.equal(signedInArrivalTarget(organizer, { redirect }), redirect);
    assert.equal(signedInArrivalTarget(null, { redirect }), null);
  }
});

test('none of those pages sends a signed-in visitor without the role back to /login', () => {
  for (const file of Object.values(TEAM_PAGES)) {
    const source = fs.readFileSync(path.join(__dirname, '../../pages/organizer', file), 'utf8');
    for (const line of source.split('\n').filter((l) => /needsLogin =|if \(.*\) router\.(push|replace)\('\/login/.test(l))) {
      assert.doesNotMatch(line, /ORGANIZER|roles/, file);
    }
  }
});

test('after logging out a page sends its visitor to /login, otherwise to /access-denied', () => {
  assert.equal(accessDeniedPath(), '/access-denied');
  setSigningOut(true);
  assert.equal(accessDeniedPath(), '/login');
  setSigningOut(false);
  assert.equal(accessDeniedPath(), '/access-denied');
});

test('"access denied" knows the page that was asked for, and its Log In link leads back there', () => {
  const at = (pathname: string, search = '') => { (globalThis as any).window = { location: { pathname, search } }; };
  try {
    at('/admin/users/7', '?tab=xp');
    assert.equal(accessDeniedPath(), '/access-denied?redirect=%2Fadmin%2Fusers%2F7%3Ftab%3Dxp');
    assert.equal(loginPath('/admin/users/7?tab=xp'), '/login?redirect=%2Fadmin%2Fusers%2F7%3Ftab%3Dxp');
    at('/access-denied', '?redirect=%2Fadmin');
    assert.equal(accessDeniedPath(), '/access-denied');
    assert.equal(loginPath(), '/login'); // never back to "access denied"
    assert.equal(loginPath('//evil.example'), '/login');
  } finally {
    delete (globalThis as any).window;
  }
  // Signed in as someone who may not see it: no link to sign in, so no way round in circles
  const page = fs.readFileSync(path.join(__dirname, '../../pages/access-denied.tsx'), 'utf8');
  assert.match(page, /\} else if \(user\) \{[\s\S]*\} else \{\s*\/\/ Not logged in[\s\S]*loginPath\(typeof asked === 'string' \? asked : '\/'\)/);
  assert.equal(signedInArrivalTarget(shopper, { redirect: '/admin/users/7' }), '/');
  // The hook works it out in its effect: while rendering, the address would change once "access denied" has opened
  for (const file of ['organizer/dashboard.tsx', 'organizer/platforms.tsx']) {
    assert.match(fs.readFileSync(path.join(__dirname, '../../pages', file), 'utf8'), /useRedirectWhen\(noAccess, '\/access-denied'\)/, file);
  }
});

test('the public organizer profile is not an organizer page', () => {
  assert.equal(signedInArrivalTarget(shopper, { redirect: '/organizers/abc' }), '/organizers/abc');
});

test('the sign-in pages are never a destination', () => {
  assert.equal(signedInArrivalTarget(shopper, { redirect: '/login?redirect=/login' }), '/');
  assert.equal(signedInArrivalTarget(shopper, { redirect: '/register' }), '/');
});

test('a malformed path falls back instead of throwing', () => {
  assert.equal(signedInArrivalTarget(shopper, { redirect: '/%E0%A4%A' }), '/');
});

test('a ?message= notice keeps the visitor on the page so it can be read', () => {
  assert.equal(signedInArrivalTarget(organizer, { message: 'This email is already registered.', redirect: '/shopper/bids' }), null);
  assert.equal(signedInArrivalTarget(shopper, { message: '' }), '/');
});

test('a second redirect within the window counts as a loop', () => {
  assert.equal(isArrivalLoop(0, 5_000), false);
  assert.equal(isArrivalLoop(1_000, 1_000 + ARRIVAL_LOOP_WINDOW_MS - 1), true);
  assert.equal(isArrivalLoop(1_000, 1_000 + ARRIVAL_LOOP_WINDOW_MS), false);
  assert.equal(isArrivalLoop(9_000, 1_000), false); // clock moved back
});

test('a page that needs a sign-in is where the visitor comes back to', () => {
  assert.equal(loginPath('/shopper/history?view=disputes'), '/login?redirect=%2Fshopper%2Fhistory%3Fview%3Ddisputes');
  (globalThis as any).window = { location: { pathname: '/organizer/add-items/s1', search: '' } };
  assert.equal(loginPath(), '/login?redirect=%2Forganizer%2Fadd-items%2Fs1');
  assert.equal(signedInArrivalTarget(organizer, { redirect: '/organizer/add-items/s1' }), '/organizer/add-items/s1');
  setSigningOut(true); // whoever signs in next may be someone else
  assert.equal(loginPath(), '/login');
  setSigningOut(false);
  delete (globalThis as any).window;
});

test('it never leads off the site, or round in a circle', () => {
  for (const from of ['', '/', '/?q=lamp', '/login', '/login?message=x', '/register?ref=a', '//evil.example', 'https://evil.example', '/\\evil.example']) {
    assert.equal(loginPath(from), '/login', from);
  }
});

test('no page sends a visitor to sign in without saying where they came from', () => {
  const root = process.cwd();
  const files = (dir: string): string[] =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(`${dir}/${entry.name}`) : entry.name.endsWith('.tsx') ? [`${dir}/${entry.name}`] : []);
  // These two are no page to come back to: a used email link, and the age question of a sign-up
  const bare = files('pages').filter((file) => /router\.(push|replace)\('\/login'\)/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(bare.sort(), ['pages/age-verify.tsx', 'pages/verify-email.tsx']);
  assert.match(fs.readFileSync(path.join(root, 'hooks/useRedirect.ts'), 'utf8'), /url === '\/login' \? loginPath\(\) : url/);
});

test('"access denied" that came up while a sign-in was settling leads on, for who may open the page only', () => {
  const admin = { role: 'USER', roles: ['ADMIN'] };
  assert.equal(pageToTryAgain(admin, '/admin/users?tab=xp'), '/admin/users?tab=xp');
  assert.equal(pageToTryAgain({ role: 'ORGANIZER' }, '/admin/users'), null);
  assert.equal(pageToTryAgain({ role: 'USER' }, '/organizer/dashboard'), null);
  assert.equal(pageToTryAgain(null, '/admin/users'), null);
  for (const elsewhere of ['https://example.org/admin', '//example.org', '/login', undefined]) assert.equal(pageToTryAgain(admin, elsewhere), null);
});
