// Run: node extension/tests/fas-fb-live.test.js
const test = require('node:test');
const assert = require('node:assert');
const { liveListingFor } = require('../fas-fb-live.js');

const item = (id, title, listed) => ({ id, title, marketplaceListedFacebook: !!listed });
const items = [
  item('lamp', 'Oberon Ale Mini Keg Table Lamp with Orange Shade, 2008'),
  item('speaker', 'Celestion G12 Vintage 30 Guitar Speaker Cabinet, Stage Right 5w 60W 8-Ohm'),
  item('tank12', 'Amtrol THERM-X-TROL ST-12 Expansion Tank, Domestic Hot Water'),
  item('tank60', 'Amtrol THERM-X-TROL Code ST-60V Expansion Tank, Domestic Potable Hot Water'),
  item('d71', '1971 D Eisenhower Dollar Circulated US Mint Coin Ike'),
  item('d72', '1972 D Eisenhower Dollar Circulated US Mint Coin Ike', true),
  item('tin', 'Vintage "Sea World" Ashtray Metal Tin from 1976 - 5 3/4" x 1\u00bc"'),
  item('lp1', 'Songs of Christmas, Loy Norrix High School Vinyl Record, 1987'),
  item('lp2', 'Peace on Earth, Loy Norrix High School Choirs Vinyl Records, Delta Records')
];
const byId = (id) => items.find((x) => x.id === id);
const match = (id, ...live) => liveListingFor(byId(id), items, live.map((t) => [t, '$10']));

test('a reworded title of the same item is found', () => {
  assert.ok(match('lamp', 'Oberon Ale Beer Bottle Table Lamp with Orange Shade, 2008'));
  assert.ok(match('speaker', 'Celestion Vintage 30 G12 Guitar Speaker, 12-inch, 8 Ohm'));
  assert.ok(match('tank12', 'Amtrol ST-12 Therm-X-Trol'));
});
test('a different model, year or record is not', () => {
  assert.strictEqual(match('tank60', 'Amtrol ST-12 Therm-X-Trol'), null);
  assert.strictEqual(match('d71', '1976 D Eisenhower Dollar Circulated US Mint Coin Ike'), null);
  assert.strictEqual(match('lp2', 'Songs of Christmas, Loy Norrix High School Vinyl Record, 1987'), null);
  assert.strictEqual(match('lamp', 'Brass Table Lamp, Mid-Century Modern, Pleated Cream Shade'), null);
});
test("a card that is another item's exact title belongs to that item", () => {
  assert.strictEqual(match('d71', '1972 D Eisenhower Dollar Circulated US Mint Coin Ike'), null);
});
test('its own exact title counts as live, unless a listed twin explains the card', () => {
  assert.ok(match('tin', 'Vintage "Sea World" Ashtray Metal Tin from 1976 - 5 3/4" x 1\u00bc"'));
  const twins = [item('a', 'Blue Glass Vase Tall Pair', false), item('b', 'Blue Glass Vase Tall Pair', true)];
  assert.strictEqual(liveListingFor(twins[0], twins, [['Blue Glass Vase Tall Pair']]), null);
});
