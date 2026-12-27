'use strict';
// The daily renewal alarm must survive extension reloads: run with `node extension/tests/fas-renew-alarm.test.js`.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8').replace(/\r\n/g, '\n');
const start = src.indexOf("const FAS_RENEW_ALARM = ");
const end = src.indexOf('chrome.runtime.onInstalled.addListener(ensureRenewAlarm);');
assert.ok(start > 0 && end > start, 'renewal alarm block found');
const block = src.slice(start, end);

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const DAY = 1440 * MIN;

async function run(stored, existing) {
  const created = [];
  const chrome = {
    alarms: { get: async () => existing, create: (name, opts) => created.push({ name, opts }) },
    storage: { local: { get: async () => stored } },
  };
  const ensure = new Function('chrome', 'Date', block + '\nreturn ensureRenewAlarm;')(chrome, { now: () => NOW });
  await ensure();
  return created;
}

(async () => {
  const never = await run({}, undefined);
  assert.strictEqual(never.length, 1);
  assert.strictEqual(never[0].opts.when, NOW + 10 * MIN, 'never run: soon');
  assert.strictEqual(never[0].opts.periodInMinutes, 1440);

  const overdue = await run({ fasLastRenewAlarmFiredAt: NOW - 3 * DAY }, undefined);
  assert.strictEqual(overdue[0].opts.when, NOW + 10 * MIN, 'overdue: soon');

  const recent = await run({ fasLastRenewAlarmFiredAt: NOW - 60 * MIN }, undefined);
  assert.strictEqual(recent[0].opts.when, NOW - 60 * MIN + DAY, 'ran recently: a day after that run, not after the reload');

  const future = await run({ fasLastRenewAlarmFiredAt: NOW + 5 * DAY }, undefined);
  assert.strictEqual(future[0].opts.when, NOW + DAY, 'a clock that moved back never delays more than a day');

  assert.strictEqual((await run({}, { name: 'fasRenewNudge' })).length, 0, 'an existing alarm is left alone');
  console.log('fas-renew-alarm: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
