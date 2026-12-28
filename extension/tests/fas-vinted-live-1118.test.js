// 1.0.118: what the wardrobe says about each listing, and the "covered by a kit" mark in the popup.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const FVD = require('../fas-vinted-drafts.js');

test('wardrobe rows map to one state', () => {
  const row = (o) => Object.assign({ id: 1, title: 't', is_draft: false, is_closed: false, is_hidden: false }, o);
  assert.equal(FVD.wardrobeState(row({})), 'live');
  assert.equal(FVD.wardrobeState(row({ is_reserved: true })), 'live');
  assert.equal(FVD.wardrobeState(row({ is_hidden: true })), 'hidden');
  assert.equal(FVD.wardrobeState(row({ is_closed: true, item_closing_action: 'sold' })), 'sold');
  assert.equal(FVD.wardrobeState(row({ is_closed: true })), null);
  assert.equal(FVD.wardrobeState(row({ is_draft: true })), null);
  assert.equal(FVD.wardrobeState(null), null);
});

test('an item a listed kit covers is marked, and an item that is live itself stays live', () => {
  assert.equal(FVD.popupPresence({ id: 'a', vintedDuplicateOf: 'Coin tubes' }, [], {}, Date.now()), 'covered');
  assert.equal(FVD.popupPresence({ id: 'a', vintedDuplicateOf: 'Coin tubes', marketplaceListedVinted: true }, [], {}, Date.now()), 'live');
  assert.equal(FVD.popupPresence({ id: 'a' }, [], {}, Date.now()), null);
});

test('the live report goes out only after a complete read, and unsettled sales are named as such', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'fas-vinted.js'), 'utf8');
  const check = src.slice(src.indexOf('async function vintSoldMaybeCheck()'));
  assert.ok(check.indexOf('if (!read.ok)') < check.indexOf('await vintSendLive(read, reported)'));
  assert.equal(check.split('await vintSendLive(read, reported)').length - 1, 2);
  assert.match(src, /state: 'unsettled'/);
});
