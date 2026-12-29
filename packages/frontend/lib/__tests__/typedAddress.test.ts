import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADDRESS_MISMATCH, CITY_NEEDED, TYPED_ADDRESS_HINT,
  locateTypedAddress, pinFor, sameAddress, settleAddress, splitTypedAddress, type PlacedAddress,
} from '../typedAddress';

const none = { city: '', state: '', zip: '' };
const onFile = { city: 'Paw Paw', state: 'MI', zip: '49079' };
const parts = (address: string, city = '', state = '', zip = '') => ({ address, city, state, zip });
const troy: PlacedAddress = { ...parts('9 Elm St', 'Troy', 'MI', '48083'), lat: 1, lng: 2 };
const mall: PlacedAddress = { ...parts('1 Mall Rd', 'Paw Paw', 'MI', '49079'), lat: 10, lng: 20 };

test('a full line is split, whatever was on file', () => {
  const want = parts('123 Main St', 'Grand Rapids', 'MI', '49503');
  for (const line of [
    '123 Main St, Grand Rapids, MI 49503', ' 123 Main St,Grand Rapids , mi 49503, USA', '123 Main St, Grand Rapids, MI 49503 US',
    '123 Main St, Grand Rapids MI 49503', '123 Main St, Grand Rapids, Michigan 49503', '123 Main St, Grand Rapids, MI, 49503',
    '123 Main St, Grand Rapids, Kent County, MI 49503',
  ]) {
    assert.deepEqual(splitTypedAddress(line, onFile), want, line);
    assert.deepEqual(splitTypedAddress(line, none), want, line);
  }
  assert.deepEqual(splitTypedAddress('123 Main St, Grand Rapids MI', onFile), { ...want, zip: '' });
  assert.deepEqual(splitTypedAddress('123 Main St, Suite 4, Grand Rapids, MI', none), parts('123 Main St, Suite 4', 'Grand Rapids', 'MI'));
  assert.deepEqual(splitTypedAddress('1 King St, Hope, BC V0X 1L0, Canada', none), parts('1 King St', 'Hope', 'BC', 'V0X 1L0'));
  assert.deepEqual(splitTypedAddress('5 Oak St, East Lansing, MI 48823', none), parts('5 Oak St', 'East Lansing', 'MI', '48823'));
  assert.deepEqual(splitTypedAddress('5 Oak St, New York, NY 10001', none), parts('5 Oak St', 'New York', 'NY', '10001'));
  assert.deepEqual(splitTypedAddress('5 Oak St Paw Paw MI 49079', onFile), parts('5 Oak St', 'Paw Paw', 'MI', '49079'));
});

test('a street alone keeps the city on file, word for word', () => {
  for (const street of ['123 Main St Unit 4', '5 Campus', '5 Elm Ct', '219 E Michigan', '5 US Highway 31 N', '40 Via La', '5 Oak St, Suite B', '9 Court St', '7 Drop In']) {
    assert.deepEqual(splitTypedAddress(street, onFile), { address: street, ...onFile }, street);
  }
  assert.deepEqual(splitTypedAddress('5 Oak St, Paw Paw', onFile), { address: '5 Oak St', ...onFile });
});

test('a line that may name another city is never saved under the one on file', () => {
  for (const line of [
    '5 Oak St Grand Rapids MI 49503', '5 Oak St Grand Rapids, MI 49503', '5 Oak St, Grand Rapids', '5 Oak St Grand Rapids',
    '5 Oak St Grand Rapids Michigan', '5 Oak St, Grand Rapids 49503', '5 Oak St, MI 49503', 'Grand Rapids, MI', '  ',
  ]) assert.equal(splitTypedAddress(line, onFile), null, line);
  assert.equal(splitTypedAddress('123 Main St', none), null);
});

test('boxes: a full line fills the empty ones, a contradiction and a missing city are reported', () => {
  const full = parts('5 Oak St', 'Grand Rapids', 'MI', '49503');
  assert.deepEqual(settleAddress(parts('5 Oak St, Grand Rapids, MI 49503')), full);
  assert.deepEqual(settleAddress(parts('5 Oak St, Grand Rapids MI 49503', '', 'mi')), { ...full, state: 'mi' });
  assert.deepEqual(settleAddress(parts('5 Oak St, Grand Rapids, MI', 'Grand Rapids', 'MI', '49503')), full);
  assert.deepEqual(settleAddress(parts('5 Oak St Grand Rapids MI 49503', 'grand rapids', 'MI')), { ...full, city: 'grand rapids' });
  assert.deepEqual(settleAddress(parts('5 Oak St, Grand Rapids, MI 49503', 'Troy', 'MI')), { problem: ADDRESS_MISMATCH });
  assert.deepEqual(settleAddress(parts('5 Oak St Grand Rapids MI 49503', 'Troy', 'MI')), { problem: ADDRESS_MISMATCH });
  assert.deepEqual(settleAddress(parts('5 Oak St, Troy, MI 48083', 'Troy', 'OH')), { problem: ADDRESS_MISMATCH });
  for (const line of ['5 Oak St', '5 Oak St Grand Rapids MI 49503', 'Grand Rapids, MI']) {
    assert.deepEqual(settleAddress(parts(line)), { problem: CITY_NEEDED }, line);
  }
  assert.deepEqual(settleAddress(parts('5 Oak St', 'Troy')), { problem: CITY_NEEDED });
  // Anything that names no state is left as typed: the boxes say where it is.
  for (const line of ['', '5 Oak St', '12 St Clair Ct', '123 Main St, Maple Lake Mall', '123 Main St, Big Store Co', 'Troy, MI']) {
    const typed = parts(line, 'Troy', 'MI', '48083');
    assert.deepEqual(settleAddress(typed), typed, line);
  }
});

test('a pin belongs to exactly the street, city, state and ZIP it was found for', () => {
  assert.deepEqual(pinFor(parts(' 9 elm  st', 'troy', 'mi', '48083'), troy), { lat: 1, lng: 2 });
  assert.deepEqual(pinFor(parts('9 Elm St, Troy, MI 48083'), troy), { lat: 1, lng: 2 }); // the same, in one box
  for (const change of [{ address: '10 Elm St' }, { city: 'Flint' }, { state: 'OH' }, { zip: '48084' }, { zip: '' }]) {
    assert.equal(pinFor({ ...troy, ...change }, troy), null, JSON.stringify(change));
  }
  assert.equal(pinFor(troy, null), null);
  assert.equal(pinFor(troy, { ...troy, lat: null }), null);
  assert.equal(sameAddress(parts('5 Campus', 'Troy', 'MI'), parts('5 Camp', 'Troy', 'MI')), false);
});

test('the lookup gives a position, or says what is wrong', async () => {
  const line = '123 Main St, Grand Rapids, MI 49503';
  assert.deepEqual(await locateTypedAddress(line, none, [], async (url, { params }) => {
    assert.deepEqual([url, params.city], ['/geocode', 'Grand Rapids']);
    return { data: { lat: 42.9, lng: -85.6 } };
  }), { address: '123 Main St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: 42.9, lng: -85.6 });

  const failing = (status: number) => async () => { throw { response: { status } }; };
  assert.match((await locateTypedAddress(line, none, [], failing(404)) as any).problem, /couldn't find/);
  assert.match((await locateTypedAddress(line, none, [], failing(500)) as any).problem, /busy/);
  assert.deepEqual(await locateTypedAddress('123 Main St', none, [], failing(500)), { problem: TYPED_ADDRESS_HINT });
});

test('an address whose position is known is not looked up, and keeps its own city', async () => {
  const noLookup = async () => { throw new Error('looked up'); };
  // Troy was picked, then the hub's own street typed again: that is the hub's address, not one in Troy.
  assert.deepEqual(await locateTypedAddress('1 mall rd', troy, [troy, mall], noLookup), mall);
  assert.deepEqual(await locateTypedAddress('1 Mall Rd, Paw Paw, MI 49079', troy, [troy, mall], noLookup), mall);
  assert.deepEqual(await locateTypedAddress('9 Elm St', troy, [troy, mall], noLookup), troy);
  // The same street in two towns: the one picked last.
  const other = { ...mall, address: '9 Elm St' };
  assert.deepEqual(await locateTypedAddress('9 Elm St', troy, [troy, other], noLookup), troy);
  assert.deepEqual(await locateTypedAddress('9 Elm St, Paw Paw MI 49079', troy, [troy, other], noLookup), other);
});
