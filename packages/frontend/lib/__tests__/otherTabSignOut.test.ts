/**
 * Signing out in one tab signs the others out too, but never one that has just signed in as someone else.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JUST_SIGNED_IN_MS, onOtherTabSignOut } from '../otherTabSignOut';

const now = 1_000_000;

test('a tab that has been signed in for a while leaves at once', () => {
  assert.equal(onOtherTabSignOut({ markerIsBack: false, signedInAt: now - JUST_SIGNED_IN_MS, now }), 'leave');
  assert.equal(onOtherTabSignOut({ markerIsBack: false, signedInAt: 0, now }), 'leave');
});

test('a tab that signed in moments ago asks the server who it is', () => {
  assert.equal(onOtherTabSignOut({ markerIsBack: false, signedInAt: now - 500, now }), 'ask');
});

test('so does one in a browser where someone has signed in again', () => {
  assert.equal(onOtherTabSignOut({ markerIsBack: true, signedInAt: now - JUST_SIGNED_IN_MS * 5, now }), 'ask');
});

test('leaving clears the person after their answers, and a late reply never undoes a new sign-in', () => {
  const auth = fs.readFileSync(path.join(process.cwd(), 'components/AuthContext.tsx'), 'utf8');
  const leave = auth.slice(auth.indexOf('const leaveSession ='), auth.indexOf('const askWhoItIs ='));
  assert.ok(leave.indexOf('onPersonChange?.()') > 0);
  assert.ok(leave.indexOf('onPersonChange?.()') < leave.indexOf('setUser(null)'));
  const ask = auth.slice(auth.indexOf('const askWhoItIs ='), auth.indexOf('const onStorage ='));
  assert.ok((ask.match(/if \(change\.current !== asked\) return;/g) ?? []).length === 2);
  assert.match(auth, /const login = useCallback\(\(token: string\) => \{\n    change\.current \+= 1;/);
});

// Pages about one member send a signed-out visitor to sign in. A page added here must do the same.
test('member pages lead to sign-in once nobody is signed in', () => {
  const pages = [
    'profile', 'coupons', 'wishlists', 'shopper/achievements', 'shopper/bids', 'shopper/bounties/submissions', 'shopper/dashboard',
    'shopper/explorer-profile', 'shopper/history', 'shopper/holds', 'shopper/league', 'shopper/pay-request/[requestId]',
    'shopper/rare-finds', 'shopper/referrals', 'shopper/reputation', 'shopper/saved-searches', 'shopper/settings', 'shopper/wishlist',
    'organizer/discount-rules', 'organizer/plan/[saleId]', 'organizer/settlement/[saleId]', 'organizer/subscription',
    'organizer/trails/[saleId]', 'organizer/line-queue/index', 'organizer/line-queue/[id]',
  ];
  for (const page of pages) {
    const source = fs.readFileSync(path.join(process.cwd(), `pages/${page}.tsx`), 'utf8');
    assert.match(source, /useRedirectWhen\(\s*needsLogin[^,]*,\s*[`']\/login|router\.push\((loginPath\(\)|[`']\/login)/, page);
  }
});
