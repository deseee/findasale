// Listing form: photo order and limit, incomplete photos, and the Shipping Terms step. DOM and chrome.* are STUBBED.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const FB = read('fas-content.js');
const ENG = read('fas-edit-engine.js');

// A top-level (two-space indented) function of the content script.
function fn(name) {
  const m = new RegExp('\\n  (async )?function ' + name + '\\([\\s\\S]*?\\n  }\\n').exec(FB);
  assert.ok(m, 'not found: ' + name);
  return m[0];
}
const line = (start) => { const i = FB.indexOf(start); assert.ok(i >= 0, 'not found: ' + start); return FB.slice(i, FB.indexOf('\n', i)); };

function photos(reply) {
  const asked = [];
  const added = [];
  const chrome = { runtime: { sendMessage: async (m) => { asked.push(m.urls); return reply(m.urls, asked.length); } } };
  const input = { dispatchEvent() {} };
  class DT { constructor() { this.files = added; this.items = { add: (f) => added.push(f) }; } }
  class FileStub { constructor(b, name) { this.name = name; } }
  const run = new Function('chrome', 'SEL', 'T', 'DataTransfer', 'File', 'Event', 'atob',
    line('const FB_PHOTO_LIMIT') + fn('injectPhotos') + 'return injectPhotos;')(
    chrome, { photoInput: () => input }, () => {}, DT, FileStub, class {}, (b) => Buffer.from(b, 'base64').toString('binary'));
  return { run, asked, added };
}
const ok = (urls) => ({ ok: true, dataUrls: urls.map(() => 'data:image/jpeg;base64,AAAA') });
const urls = (n) => Array.from({ length: n }, (_, i) => 'u' + i);

test('the first ten photos are attached, in order', async () => {
  const h = photos(ok);
  assert.strictEqual(await h.run(urls(13)), true);
  assert.deepStrictEqual(h.asked, [urls(10)]);
  assert.strictEqual(h.added.length, 10);
});

test('missing photos are retried once, then reported as not complete', async () => {
  const short = photos((u) => ok(u.slice(1)));
  assert.strictEqual(await short.run(urls(3)), false);
  assert.strictEqual(short.asked.length, 2);
  const recovered = photos((u, call) => ok(call === 1 ? u.slice(1) : u));
  assert.strictEqual(await recovered.run(urls(3)), true);
});

function terms(pageText, moves) {
  const clicks = [];
  const location = { href: 'https://www.facebook.com/marketplace/create/item?step=delivery' };
  const document = { body: { innerText: pageText } };
  const waitFor = async (check) => { if (moves) location.href += '&moved=1'; const v = check(); if (!v) throw new Error('timeout'); return v; };
  const api = new Function('document', 'location', 'clickButton', 'waitFor', 'T', 'overlay', 'hardError',
    line('const SHIPPING_TERMS_TEXT') + '\n' + line('const TERMS_WAIT_MS') + fn('shippingTermsShown') + fn('clickNext') +
    'return { clickNext, shippingTermsShown };')(
    document, location, async (t) => clicks.push(t), waitFor, () => {}, () => {}, (step, msg) => new Error(msg));
  return { api, clicks };
}
const NOTICE = 'By selecting Next, you agree to Facebook\u2019s\nShipping Terms.';

test('Next is pressed normally when the page asks for no agreement', async () => {
  const h = terms('Shipping label. Package weight.', false);
  await h.api.clickNext('Delivery');
  assert.deepStrictEqual(h.clicks, ['Next']);
});

test('Next is never pressed when it would agree to the Shipping Terms', async () => {
  const waited = terms(NOTICE, true);
  await waited.api.clickNext('Delivery');
  assert.deepStrictEqual(waited.clicks, []);
  const timedOut = terms(NOTICE, false);
  await assert.rejects(timedOut.api.clickNext('Delivery'), /waiting on your answer to its Shipping Terms/);
  assert.deepStrictEqual(timedOut.clicks, []);
});

test('every step button goes through the check, and the edit engine has it too', () => {
  assert.ok(!/await clickButton\('Next', '(Item details|Delivery|Offer)'\)/.test(FB));
  assert.ok(FB.indexOf('if (shippingTermsShown()) throw') < FB.indexOf("await clickButton('Publish', 'Audience')"));
  assert.ok(ENG.indexOf('shipping_terms_needs_you') < ENG.indexOf('// Save: prefer an explicit Save/Update/Publish'));
});

test('a rejection right after Publish is reported, and incomplete photos stop an automatic publish', () => {
  assert.ok(/seen === 'rejected'\) \{ try \{ await chrome\.runtime\.sendMessage\(\{ type: 'fbListingRejected'/.test(FB));
  assert.ok(/if \(!photosOk && autoPublish\) throw hardError\('Photos'/.test(FB));
});

test('the listing address is taken from the card only when one card links to one listing', () => {
  const build = (cards, ids) => new Function('SEL', fn('listingUrlFromCard') + 'return listingUrlFromCard;')(
    { listingCardsByTitle: () => cards, fbCardIsPending: (c) => !!c.pending, cardListingIds: () => ids });
  assert.strictEqual(build([{}], ['123456789'])('t'), 'https://www.facebook.com/marketplace/item/123456789/');
  assert.strictEqual(build([{}, {}], ['123456789'])('t'), null);
  assert.strictEqual(build([{}], [])('t'), null);
  assert.strictEqual(build([{ pending: true }], ['123456789'])('t'), null);
});
