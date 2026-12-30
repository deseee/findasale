/**
 * The kinds of sale in edit-sale: only what the server takes, older kinds shown as what they are called today, and nothing
 * sent (so nothing lost) until the organizer changes it. The server's side is in packages/backend/src/__tests__/saleTypeEdit.test.ts.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SALE_SUBTYPES } from '../sale-subtypes';
import { parseSaleTypeValue, SALE_TYPES, saleTypeGroups, saleTypeOf, saleTypeToSave, saleTypeValue, switchSaleType, type StoredSaleType } from '../saleTypeChoice';

const read = (name: string) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const options = (stored?: StoredSaleType) => saleTypeGroups(stored).flatMap((g) => g.options.map((o) => o.value));

test('the types are the ones the server takes, and every one can be picked', () => {
  const server = /saleType: z\.enum\(\[([^\]]+)\]/.exec(read('../../../backend/src/controllers/saleController.ts'))![1];
  const taken = server.split(',').map((s) => s.trim().replace(/'/g, ''));
  assert.deepEqual(Object.keys(SALE_TYPES).sort(), taken.sort());
  assert.deepEqual(options().map((v) => parseSaleTypeValue(v).saleType).filter((t, i, all) => all.indexOf(t) === i).sort(), taken.sort()); // nine of sixteen were refused
  // Every subtype once, under its own type.
  for (const [type, subtypes] of Object.entries(SALE_SUBTYPES)) {
    for (const { value } of subtypes) assert.equal(options().filter((v) => v === `${type}:${value}`).length, 1, value);
  }
});

test('an older kind of sale is shown as what says the same today', () => {
  const shown = (saleType: string) => {
    const { saleType: type, saleSubtype, isCharitySale, isOnlineOnly } = saleTypeOf({ saleType });
    return [type, saleSubtype, isCharitySale, isOnlineOnly];
  };
  assert.deepEqual(shown('MOVING'), ['YARD', 'moving', false, false]);
  assert.deepEqual(shown('GARAGE'), ['YARD', 'yard', false, false]);
  assert.deepEqual(shown('DOWNSIZING'), ['ESTATE', 'downsizing', false, false]);
  assert.deepEqual(shown('LIQUIDATION'), ['ESTATE', 'liquidation', false, false]);
  assert.deepEqual(shown('SWAP_MEET'), ['FLEA_MARKET', 'swap_meet', false, false]);
  assert.deepEqual(shown('POPUP'), ['FLEA_MARKET', 'popup', false, false]);
  assert.deepEqual(shown('CONSIGNMENT'), ['RETAIL', 'consignment', false, false]);
  assert.deepEqual(shown('CHARITY'), ['ESTATE', 'estate', true, false]);
  assert.deepEqual(shown('ONLINE'), ['ESTATE', 'estate', false, true]);
  // All of them are in the list, so the box shows the right one.
  for (const saleType of ['MOVING', 'GARAGE', 'DOWNSIZING', 'LIQUIDATION', 'SWAP_MEET', 'POPUP', 'CONSIGNMENT', 'CHARITY', 'ONLINE']) {
    assert.ok(options({ saleType }).includes(saleTypeValue(saleTypeOf({ saleType }))), saleType);
  }
});

test('nothing is sent while nobody changes it, whatever is stored', () => {
  for (const stored of [
    { saleType: 'MOVING' }, { saleType: 'CHARITY', saleSubtype: null }, { saleType: 'YARD', saleSubtype: null }, { saleType: 'AUCTION', saleSubtype: 'moving' },
    { saleType: 'YARD', saleSubtype: 'moving', isCharitySale: true, isOnlineOnly: true }, { saleType: 'BUSINESS_CORPORATE' }, { saleType: 'BOOTH' }, {},
  ] as StoredSaleType[]) {
    assert.deepEqual(saleTypeToSave(saleTypeOf(stored), stored), {}, JSON.stringify(stored));
  }
});

test('a change sends the type with its subtype, and no subtype from before', () => {
  const stored = { saleType: 'YARD', saleSubtype: 'moving', isCharitySale: true };
  const pick = (value: string) => saleTypeToSave({ ...saleTypeOf(stored), ...parseSaleTypeValue(value) }, stored);
  assert.deepEqual(pick('YARD:yard'), { saleType: 'YARD', saleSubtype: 'yard' });
  assert.deepEqual(pick('RETAIL:consignment'), { saleType: 'RETAIL', saleSubtype: 'consignment' });
  assert.deepEqual(pick('BOOTH:'), { saleType: 'BOOTH' }); // the server drops "moving" when the type changes
  assert.deepEqual(saleTypeToSave({ ...saleTypeOf(stored), isCharitySale: false }, stored), { isCharitySale: false });
  assert.deepEqual(saleTypeToSave({ ...saleTypeOf(stored), isOnlineOnly: true }, stored), { isOnlineOnly: true });
});

test('picking another kind for an older one sends all of it', () => {
  const charity = { saleType: 'CHARITY' };
  assert.deepEqual(saleTypeToSave({ ...saleTypeOf(charity), saleSubtype: 'downsizing' }, charity), {
    saleType: 'ESTATE', saleSubtype: 'downsizing', isCharitySale: true, isOnlineOnly: false,
  });
  const moving = { saleType: 'MOVING' };
  assert.deepEqual(saleTypeToSave({ ...saleTypeOf(moving), saleSubtype: 'yard', isCharitySale: true }, moving), {
    saleType: 'YARD', saleSubtype: 'yard', isCharitySale: true, isOnlineOnly: false,
  });
});

test('a mark alone is sent alone, and never turns an older kind into another', () => {
  const save = (stored: StoredSaleType, mark: object) => saleTypeToSave({ ...saleTypeOf(stored), ...mark }, stored);
  for (const saleType of ['CONSIGNMENT', 'MOVING', 'GARAGE', 'DOWNSIZING', 'LIQUIDATION', 'SWAP_MEET', 'POPUP']) {
    // CONSIGNMENT became a storefront: always open, without dates, and refused below TEAMS.
    assert.deepEqual(save({ saleType }, { isCharitySale: true }), { isCharitySale: true }, saleType);
    assert.deepEqual(save({ saleType }, { isOnlineOnly: true }), { isOnlineOnly: true }, saleType);
    assert.deepEqual(save({ saleType, isOnlineOnly: true }, { isOnlineOnly: false }), { isOnlineOnly: false }, saleType);
  }
  assert.deepEqual(save({ saleType: 'CHARITY' }, { isOnlineOnly: true }), { isOnlineOnly: true });
  // What is saved shows the way it was ticked.
  assert.deepEqual(saleTypeOf({ saleType: 'CHARITY', isOnlineOnly: true }), { saleType: 'ESTATE', saleSubtype: 'estate', isCharitySale: true, isOnlineOnly: true });
  // The mark that is the old kind itself can only go together with it: the stored CHARITY would show as charity again.
  assert.deepEqual(save({ saleType: 'CHARITY' }, { isCharitySale: false }), { saleType: 'ESTATE', saleSubtype: 'estate', isCharitySale: false, isOnlineOnly: false });
  assert.deepEqual(save({ saleType: 'ONLINE' }, { isOnlineOnly: false }), { saleType: 'ESTATE', saleSubtype: 'estate', isCharitySale: false, isOnlineOnly: false });
});

test('create-sale: the closest fit comes back with its kind of sale', () => {
  let form: Parameters<typeof switchSaleType>[0] = { saleType: '', saleSubtype: '', pickedSubtypes: {} };
  const go = (type: keyof typeof SALE_TYPES) => { form = { ...form, ...switchSaleType(form, type) }; return form.saleSubtype; };
  assert.equal(go('ESTATE'), 'estate');
  form = { ...form, saleSubtype: 'downsizing' };
  assert.equal(go('YARD'), 'yard');
  form = { ...form, saleSubtype: 'moving' };
  assert.deepEqual([go('AUCTION') === SALE_SUBTYPES.AUCTION[0].value, go('DORM_DASH'), go('YARD'), go('ESTATE')], [true, '', 'moving', 'downsizing']);
  assert.equal(switchSaleType({ saleType: 'YARD', saleSubtype: 'moving' }, 'BOOTH').saleSubtype, ''); // a draft from before
  assert.match(read('../../pages/organizer/create-sale.tsx'), /\.\.\.switchSaleType\(form, saleType\)/);
});

test('a kind nobody knows stays in the list as it is', () => {
  const stored = { saleType: 'BUSINESS_CORPORATE' };
  assert.deepEqual(saleTypeGroups(stored)[0], { label: 'Now', options: [{ value: 'BUSINESS_CORPORATE:', label: 'Business corporate' }] });
  assert.deepEqual(saleTypeToSave({ ...saleTypeOf(stored), isCharitySale: true }, stored), { isCharitySale: true });
  assert.equal(saleTypeGroups({ saleType: 'YARD' }).length, Object.keys(SALE_TYPES).length);
});

test('edit-sale builds its list from here, sends only what changed and shows the plan message', () => {
  const edit = read('../../pages/organizer/edit-sale/[id].tsx');
  assert.match(edit, /saleTypeGroups\(sale\)\.map/);
  assert.doesNotMatch(edit, /<option value="[A-Z_]+"/);
  assert.match(edit, /\.\.\.saleTypeOf\(sale\)/);
  assert.match(edit, /saleType: _saleType, saleSubtype: _saleSubtype, isCharitySale: _isCharitySale, isOnlineOnly: _isOnlineOnly, \.\.\.rest/);
  assert.match(edit, /\.\.\.saleTypeToSave\(formDataRef\.current, sale \?\? \{\}\)/);
  const server = read('../../../backend/src/controllers/saleController.ts');
  assert.match(server, /code: 'RETAIL_MODE_REQUIRES_TEAMS'/);
  assert.match(edit, /code !== 'RETAIL_MODE_REQUIRES_TEAMS'/);
  // On Save and on Duplicate. Publishing or reopening is never refused for it.
  assert.equal(edit.match(/showStorefrontPlanError\(error\)\)/g)!.length, 2);
  for (const name of ['create-sale.tsx', 'edit-sale/[id].tsx']) assert.match(read(`../../pages/organizer/${name}`), /Storefront requires TEAMS/);
});

test('the guide to sale types says what the forms do', () => {
  const guide = read('../../data/guides/entries/pick-the-right-sale-type.ts');
  // edit-sale changes the type of a published sale too. It said "After you publish, sale type is locked", and to unpublish first.
  assert.doesNotMatch(guide, /type is locked|before publishing, not after|unpublish/i);
  assert.match(guide, /Open \*\*Edit Sale\*\*, choose another \*\*Sale Type\*\* and save\. That works before and after you publish/);
  // Consignment is a closest fit under Storefront. It had a section and a row like a type of its own.
  assert.deepEqual(SALE_SUBTYPES.RETAIL.map((s) => s.label), ['Storefront', 'Consignment Shop']);
  assert.match(guide, /Choose \*\*Storefront\*\*, then \*\*Consignment Shop\*\* as the closest fit/);
  assert.doesNotMatch(guide, /^## Consignment|^\| Consignment|Pick Consignment/m);
});

test('the guides name the kinds that can be picked, and say they can be changed after publishing', () => {
  const first = read('../../data/guides/entries/create-your-first-sale.ts');
  const organizerGuide = read('../../pages/guide.tsx').replace(/&amp;/g, '&');
  for (const label of Object.values(SALE_TYPES)) {
    assert.ok(/tap one of these: [^\n]+/.exec(first)![0].includes(label), label); // had Consignment and Pop-Up/Retail
    assert.ok(/<strong>Sale Type<\/strong>[\s\S]+?Edit Sale\./.exec(organizerGuide)![0].includes(label), label); // had Regular or Auction
  }
  const dir = path.join(__dirname, '../../data/guides/entries');
  for (const name of fs.readdirSync(dir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /type is locked|before publishing, not after|Pop-Up\/Retail|^\| Consignment \|/m, name);
  }
});
