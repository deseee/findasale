/** What the referral pages promise and count. Run: npm test (node:test through tsx) */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REFERRAL_XP, referralNumbers } from '../referralInfo';

const read = (file: string) => fs.readFileSync(path.join(__dirname, file), 'utf8');

test('the amounts are the ones the server pays', () => {
  const xp = read('../../../backend/src/services/xpService.ts');
  assert.match(xp, new RegExp(`REFERRAL_SIGNUP: ${REFERRAL_XP.signup},`));
  assert.match(xp, new RegExp(`REFERRAL_SIGNUP: ${REFERRAL_XP.signupMonthlyLimit},`));
  assert.match(xp, new RegExp(`REFERRAL_FIRST_PURCHASE: ${REFERRAL_XP.firstPurchase},`));
  // The wait arrives with the same release; where the server names it, the page has to name the same number of days.
  const wait = read('../../../backend/src/services/referralPurchaseProof.ts').match(/SETTLE_DAYS = (\d+)/);
  if (wait) assert.equal(Number(wait[1]), REFERRAL_XP.settleDays);
});

test('friends whose bonus is still to come are not counted as paid', () => {
  assert.deepEqual(referralNumbers({ totalReferrals: 5, pendingRewards: 3 }), { joined: 5, bonusesPaid: 2, waiting: 3 });
  assert.deepEqual(referralNumbers(undefined), { joined: 0, bonusesPaid: 0, waiting: 0 });
  assert.deepEqual(referralNumbers({ totalReferrals: 1, pendingRewards: 4 }), { joined: 1, bonusesPaid: 0, waiting: 1 });
});

test('no page shows the 50 points per friend that are never paid', () => {
  for (const page of ['../../components/ReferralWidget.tsx', '../../pages/referral-dashboard.tsx', '../../pages/shopper/referrals.tsx']) {
    assert.doesNotMatch(read(page), /totalRewardsEarned|50 points/, page);
  }
});
