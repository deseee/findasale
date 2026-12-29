/**
 * loginArrival: where /login sends a visitor who arrives already signed in.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ARRIVAL_LOOP_WINDOW_MS, isArrivalLoop, signedInArrivalTarget } from '../loginArrival';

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
  for (const redirect of ['/organizer/add-items', '/organizer', '/organizer?x=1', '/%6Frganizer/pos', '/x/../organizer/pos', '/admin', '/admin/creators']) {
    assert.equal(signedInArrivalTarget(shopper, { redirect }), '/', redirect);
  }
  assert.equal(signedInArrivalTarget(organizer, { redirect: '/admin' }), '/organizer/dashboard');
  assert.equal(signedInArrivalTarget(admin, { redirect: '/organizer/workspace' }), '/');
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
