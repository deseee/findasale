'use strict';
// No "renew all" button after a recent renewal is not a failure: run with `node extension/tests/fas-cl-renew-nothing-due.test.js`.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'fas-craigslist-removal-frame.js'), 'utf8').replace(/\r\n/g, '\n');

const i = src.indexOf('function crRenewNoButtonVerdict(');
const verdict = new Function('crFmtDay', src.slice(i, src.indexOf('\n  }\n', i) + 4) + '\nreturn crRenewNoButtonVerdict;')(() => '25 Dec 2026');
const NOT_FOUND = { ok: false, reason: 'renew_all_control_not_found' };
const sum = (o) => Object.assign({ active: 224, readable: 224, renewedToday: 0, recent: 224, stale: 0, latest: new Date() }, o);

test('every active posting renewed recently: nothing due, reported as a success', () => {
  assert.deepStrictEqual(verdict(sum()), { ok: true, verified: 'nothing_due_recently_renewed', renewedOn: '25 Dec 2026' });
});
test('any older or unreadable posting, or no readable dashboard, stays a failure', () => {
  assert.deepStrictEqual(verdict(sum({ renewedToday: 200, recent: 223, stale: 1 })), NOT_FOUND);
  assert.deepStrictEqual(verdict(sum({ readable: 223, recent: 223 })), NOT_FOUND);
  assert.deepStrictEqual(verdict(sum({ active: 0, readable: 0, recent: 0 })), NOT_FOUND);
  assert.deepStrictEqual(verdict(null), NOT_FOUND);
});
test('the no-button path reads the posting dates and never clicks', () => {
  const fn = src.slice(src.indexOf('async function runCraigslistRenewAll()'), src.indexOf('// Baseline for verification'));
  assert.ok(/crRenewNoButtonVerdict\(/.test(fn));
  assert.ok(!/\.click\(\)/.test(fn));
});
