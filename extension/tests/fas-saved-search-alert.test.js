'use strict';
// Saved search alerts (extension 1.0.120): several matches say how many there are and open the search with all of them.
// Run with `node extension/tests/fas-saved-search-alert.test.js`.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const body = source.match(/async function checkSavedSearchAlerts\(\) \{[\s\S]*?\n\}\n/)[0];

const alertFor = async (match) => {
  const seen = {};
  const chrome = {
    storage: { local: { set: async (entry) => { seen.url = Object.values(entry)[0]; } } },
    notifications: { create: (_id, options) => { seen.message = options.message; } }
  };
  const apiFetch = async () => ({ ok: true, data: { matches: [{ savedSearchId: 's', name: 'Lamps', ...match }] } });
  assert.strictEqual(await new Function('chrome', 'apiFetch', body + 'return checkSavedSearchAlerts();')(chrome, apiFetch), 'notified:1');
  return seen;
};
const items = [{ title: 'Brass lamp', price: 25, saleId: 'sale1' }];
const searchPath = '/search?q=lamp&tab=items&sort=newest';

(async () => {
  assert.deepStrictEqual(await alertFor({ count: 47, items, searchPath }), { url: 'https://finda.sale' + searchPath, message: 'Brass lamp and 46 more new items. Click to see them all.' });
  assert.strictEqual((await alertFor({ count: 2, items, searchPath })).message, 'Brass lamp and 1 more new item. Click to see them all.');
  assert.strictEqual((await alertFor({ count: 2, items, searchPath, searchPathIgnoresDistance: true })).message, 'Brass lamp and 1 more new item. Click to open the search, which also shows sales farther away.');
  assert.deepStrictEqual(await alertFor({ count: 1, items, searchPath }), { url: 'https://finda.sale/sales/sale1', message: 'Brass lamp -- $25' });
  // a server without searchPath, or one that isn't a search address
  for (const path of [undefined, 'https://example.test/', '//example.test/search?']) assert.strictEqual((await alertFor({ count: 3, items, searchPath: path })).url, 'https://finda.sale/sales/sale1');
  console.log('fas-saved-search-alert: ok');
})().catch((e) => { console.error(e); process.exit(1); });
