/** Hunt Pass perks as the member sees them, and starting the free trial. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INCLUDED_PASS_PERK, grandmasterEarlyAccessPerk, huntPassDate, ownRankPerks, startHuntPassTrial } from '../huntPass';

test('the included pass is listed only when the server says the member has it', () => {
  const perks = ['90-minute holds', INCLUDED_PASS_PERK, 'Unlimited wishlist slots'];
  assert.deepEqual(ownRankPerks(perks, true), perks);
  assert.deepEqual(ownRankPerks(perks, false), ['90-minute holds', 'Unlimited wishlist slots']);
  assert.match(grandmasterEarlyAccessPerk(true), /included Hunt Pass/);
  assert.equal(grandmasterEarlyAccessPerk(false), '6-hour early access');
});

test('the end date is the same day as in the server message, wherever the member lives', () => {
  assert.equal(huntPassDate('2026-10-28T02:30:00.000Z'), 'October 28, 2026'); // still October 27 in Michigan
  for (const none of [null, undefined, '', 'soon']) assert.equal(huntPassDate(none), '');
  const server = readFileSync(join(__dirname, '../../../backend/src/routes/streaks.ts'), 'utf8');
  assert.match(server, /month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC'/);
});

test('the trial goes to the real address and updates the member', async () => {
  const urls: string[] = [];
  const result = await startHuntPassTrial(async (url) => {
    urls.push(url);
    return { data: { message: 'On!', huntPassExpiry: '2027-01-05T00:00:00Z', hasHuntPass: true, huntPassSource: 'paid' } };
  });
  assert.deepEqual(urls, ['/users/hunt-pass/trial']);
  assert.deepEqual(result, {
    hideOffer: true,
    tone: 'success',
    message: 'On!',
    user: { huntPassActive: true, huntPassExpiry: '2027-01-05T00:00:00Z', hasHuntPass: true, huntPassSource: 'paid' },
  });
});

const refusal = (status?: number, data?: unknown) => startHuntPassTrial(async () => {
  throw status ? { response: { status, data } } : new Error('Network Error');
});

test('every refusal comes back as a message, never as an error', async () => {
  const included = await refusal(409, { code: 'HUNT_PASS_INCLUDED', message: 'Already included.' });
  assert.deepEqual(included, { hideOffer: true, tone: 'info', message: 'Already included.', user: { hasHuntPass: true, huntPassSource: 'rank' } });

  const used = await refusal(409, { message: 'x' });
  assert.equal(used.hideOffer, true);
  assert.match(used.message, /already used/);
  assert.equal(used.user, undefined);

  assert.match((await refusal(401)).message, /sign in again/);
  for (const failed of [await refusal(500), await refusal()]) {
    assert.deepEqual(failed, { hideOffer: false, tone: 'error', message: 'We could not start your trial. Please try again.' });
  }
});
