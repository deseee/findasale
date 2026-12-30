/**
 * A booth sale in create-sale gets the address and hours of its mall, and only when the organizer goes on with "Vendor
 * Booth". Passing through it with the arrow keys used to replace a typed address, its map position and the hours.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseHoursTextToRange, resolveStructuredHours, withBoothVenue, withoutBoothVenue, type BeforeBooth, type BoothHub } from '../boothVenue';
import type { SaleDayHours } from '../saleDateForm';
import { pinFor, type PlacedAddress } from '../typedAddress';

const HOME = { address: '5 Oak St', city: 'Lawton', state: 'MI', zip: '49065' };
const MALL = { address: '219 E Michigan Ave', city: 'Paw Paw', state: 'MI', zip: '49079' };
const hub = (over: Partial<BoothHub> = {}): BoothHub => ({ ...MALL, lat: 42.2, lng: -85.9, hoursText: 'Tue - Sat 11 am - 6 pm', ...over });
const booths = [{ id: 'b1', hub: hub() }, { id: 'b2', hub: hub({ address: '1 Fair Rd', city: 'Allegan', zip: '49010', lat: 42.5, lng: -85.8, hoursText: null }) }];

interface Form {
  saleType: string; vendorBoothId: string | null; hubAutoFillAppliedForBoothId: string | null; beforeBooth: BeforeBooth | null;
  address: string; city: string; state: string; zip: string; placed: PlacedAddress | null;
  startTime: string; endTime: string; sameHoursEachDay: boolean; dayHours: SaleDayHours[]; title: string;
}
const typed: Form = {
  saleType: 'BOOTH', vendorBoothId: 'b1', hubAutoFillAppliedForBoothId: null, beforeBooth: null,
  ...HOME, placed: { ...HOME, lat: 42.1, lng: -85.8 }, startTime: '08:00', endTime: '14:00', sameHoursEachDay: true, dayHours: [], title: 'Barn sale',
};
const where = ({ address, city, state, zip, startTime, endTime }: Form) => [address, city, state, zip, startTime, endTime];
const MALLS = ['219 E Michigan Ave', 'Paw Paw', 'MI', '49079', '11:00', '18:00'];
const MINE = ['5 Oak St', 'Lawton', 'MI', '49065', '08:00', '14:00'];

test('going on with a booth fills in its mall, with the position that belongs to it', () => {
  const filled = withBoothVenue(typed, booths);
  assert.deepEqual(where(filled), MALLS);
  assert.deepEqual(pinFor(filled, filled.placed), { lat: 42.2, lng: -85.9 });
  assert.equal(filled.title, 'Barn sale');
  assert.deepEqual(where(typed), MINE); // not changed in place
});

test('nothing happens for another kind of sale, without a booth, or before the booths are here', () => {
  for (const form of [{ ...typed, saleType: 'YARD' }, { ...typed, vendorBoothId: null }, { ...typed, vendorBoothId: 'gone' }]) {
    assert.equal(withBoothVenue(form, booths), form); // the same object, so React renders nothing again
  }
  assert.equal(withBoothVenue(typed, null), typed);
  assert.equal(withBoothVenue(typed, [{ id: 'b1', hub: null }]), typed);
});

test('leaving the booth brings back the address, the pin and the hours typed before', () => {
  const back = withoutBoothVenue(withBoothVenue(typed, booths));
  assert.deepEqual(back, typed);
  // A sale without an address yet has none again: not the mall's.
  const empty = { ...typed, address: '', city: '', state: '', zip: '', placed: null };
  assert.deepEqual(withoutBoothVenue(withBoothVenue(empty, booths)), empty);
  // Hours typed per day too, which the mall's one pair of hours cleared.
  const perDay = { ...typed, dayHours: [{ date: '2027-02-20', startTime: '10:00', endTime: '12:00' }] };
  assert.deepEqual(withBoothVenue(perDay, booths).dayHours, []);
  assert.deepEqual(withoutBoothVenue(withBoothVenue(perDay, booths)), perDay);
});

test('what the organizer changed after the mall was filled in stays', () => {
  const filled = withBoothVenue(typed, booths);
  assert.equal(withBoothVenue({ ...filled, address: '' }, booths).address, ''); // Continue again: not filled in twice
  assert.deepEqual(where(withoutBoothVenue({ ...filled, address: '221 E Michigan Ave' })), ['221 E Michigan Ave', 'Paw Paw', 'MI', '49079', '08:00', '14:00']);
  assert.deepEqual(where(withoutBoothVenue({ ...filled, endTime: '16:00' })), ['5 Oak St', 'Lawton', 'MI', '49065', '11:00', '16:00']);
  // Step 2 spreads a one-line address over the boxes. That is still the mall's.
  const oneLine = [{ id: 'b1', hub: hub({ address: '219 E Michigan Ave, Paw Paw, MI 49079', city: null, state: null, zip: null }) }];
  assert.deepEqual(where(withoutBoothVenue({ ...withBoothVenue(typed, oneLine), ...MALL })), MINE);
});

test('another booth gets its own mall, and leaving still goes back to what was typed', () => {
  const second = withBoothVenue({ ...withBoothVenue(typed, booths), vendorBoothId: 'b2' }, booths);
  assert.deepEqual(where(second), ['1 Fair Rd', 'Allegan', 'MI', '49010', '08:00', '14:00']); // no clear hours: the typed ones, not the first mall's
  assert.deepEqual(where(withoutBoothVenue(second)), MINE);
  // Coming back to a booth fills it in again.
  const again = withBoothVenue({ ...withoutBoothVenue(second), saleType: 'BOOTH' }, booths);
  assert.equal(again.address, '1 Fair Rd');
});

test('a draft from before this was kept has nothing to bring back, and an old draft keeps the mall it confirmed', () => {
  const old = { ...typed, ...MALL, hubAutoFillAppliedForBoothId: 'b1' };
  assert.equal(withBoothVenue(old, booths), old);
  assert.equal(withoutBoothVenue(old).address, MALL.address);
});

test('hours come from the business hours when all open days agree, else from a clear line of text', () => {
  const day = (dayOfWeek: number, openTime: string, closeTime: string) => ({ dayOfWeek, openTime, closeTime });
  assert.deepEqual(resolveStructuredHours([day(0, '', ''), day(5, '10:00', '17:00'), day(6, '10:00', '17:00')]), { startTime: '10:00', endTime: '17:00' });
  assert.equal(resolveStructuredHours([day(5, '10:00', '17:00'), day(6, '09:00', '17:00')]), null);
  assert.equal(resolveStructuredHours([]), null);
  assert.deepEqual(parseHoursTextToRange('Sat-Sun 9am-4pm'), { startTime: '09:00', endTime: '16:00' });
  for (const text of ['By appointment only', 'Fri 9am-4pm, Sat 10am-2pm']) assert.equal(parseHoursTextToRange(text), null);
  const both = [{ id: 'b1', hub: hub({ organizer: { hours: [day(6, '10:00', '17:00')] } }) }];
  assert.equal(withBoothVenue(typed, both).startTime, '10:00');
});

test('create-sale fills it in on the way on, never while a kind of sale is being picked', () => {
  const create = fs.readFileSync(path.join(__dirname, '../../pages/organizer/create-sale.tsx'), 'utf8');
  assert.equal(create.match(/withBoothVenue\(/g)!.length, 3);
  assert.match(create, /if \(currentStep === 1\) setForm\(f => withBoothVenue\(f, vendorBooths\)\);\n    setCurrentStep/); // Continue
  assert.match(create, /if \(currentStep > 1\) setForm\(f => withBoothVenue\(f, vendorBooths\)\);/); // a restored draft
  assert.match(create, /const toSave = withBoothVenue\(form, vendorBooths\);/); // Save draft on step 1
  assert.match(create, /form\.saleType === 'BOOTH' \? withoutBoothVenue\(form\) : form;/);
  assert.doesNotMatch(create, /hub\.address, city: hub\.city/); // the effect that ran as soon as the booth was known
});
