/**
 * claimOutcome + linkGoogle: what a listing claim's answer means, the claim remembered until the email is verified, and
 * telling "link Google" apart from "sign in with Google".
 * Run: npm test   (node:test through tsx, no extra dependencies)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLAIM_COPY, classifyClaim, forgetClaim, rememberClaim, rememberedClaim } from '../claimOutcome';
import { isLinkingGoogle } from '../linkGoogle';

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};

test('classifyClaim: claimed, under review, and each refusal', () => {
  assert.equal(classifyClaim(200, { success: true, verified: true }), 'CLAIMED');
  assert.equal(classifyClaim(202, { success: true, pending: true }), 'PENDING');
  assert.equal(classifyClaim(403, { error: 'EMAIL_NOT_VERIFIED' }), 'VERIFY_EMAIL');
  assert.equal(classifyClaim(403, { error: 'NOT_CLAIMABLE' }), 'NOT_CLAIMABLE');
  assert.equal(classifyClaim(409, { error: 'ALREADY_CLAIMED' }), 'ALREADY_CLAIMED');
  assert.equal(classifyClaim(409, { error: 'ALREADY_ORGANIZER' }), 'ALREADY_ORGANIZER');
  assert.equal(classifyClaim(500, {}), 'FAILED');
  assert.equal(classifyClaim(undefined, undefined), 'FAILED');
  assert.equal(CLAIM_COPY.PENDING.tone, 'info');
});

test('a claim waiting for verification is remembered for that address only, and not forever', () => {
  const day = 24 * 60 * 60 * 1000;
  rememberClaim('org-1', ' Owner@Example.com ', 1000);
  assert.equal(rememberedClaim('owner@example.com', 1000 + day), 'org-1');
  assert.equal(rememberedClaim('someone@example.com', 1000 + day), null);
  assert.equal(rememberedClaim(undefined, 1000 + day), null);
  assert.equal(rememberedClaim('owner@example.com', 1000 + 15 * day), null);
  assert.equal(store.size, 0);
  store.set('fas_pending_claim', 'not json');
  assert.equal(rememberedClaim('owner@example.com'), null);
  rememberClaim('org-1', 'owner@example.com');
  forgetClaim();
  assert.equal(rememberedClaim('owner@example.com'), null);
});

test('isLinkingGoogle: only the settings pages with the marker', () => {
  assert.equal(isLinkingGoogle({ pathname: '/organizer/settings', search: '?tab=profile&linkGoogle=1' }), true);
  assert.equal(isLinkingGoogle({ pathname: '/shopper/settings', search: '?linkGoogle=1' }), true);
  assert.equal(isLinkingGoogle({ pathname: '/organizer/settings', search: '?tab=profile' }), false);
  assert.equal(isLinkingGoogle({ pathname: '/auth/oauth-callback', search: '?linkGoogle=1' }), false);
  assert.equal(isLinkingGoogle(undefined), false);
});
