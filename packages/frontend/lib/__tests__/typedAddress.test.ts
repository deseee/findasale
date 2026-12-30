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

// A state's short form at the end of a street is a direction, a lettered road or a word: only a city before a comma, or a ZIP code
// of that state after it, makes it the state.
const STREETS = [
  '1400 Monroe Ave NE', '1400 Monroe Avenue NE', '1400 MONROE AVE NE', '1400 monroe ave ne', '1400 Monroe Ave. N.E.', '1400 Monroe Ave, NE',
  '1400 Monroe Ave NE #4', '1400 Breton NE', '820 Monroe Ave NW Ste 200', '1 Carlton Ave SE Apt 2B', '44 Grandville Ave SW', '2055 28th St SE',
  '25 Ottawa Ave SW, Suite 500', '625 Kenmoor Ave SE, Building C', '100 Michigan St NE', '2540 3 Mile Rd NE', '3501 Lake Eastbrook Blvd SE',
  '1000 East Beltline Ave NE', '200 Park Place Dr NE', '12 Mile Road Northeast', 'Fairgrounds, 1400 Monroe Ave NE', '901 Woodland St NE',
  'County Road PA', 'N5050 County Road PA', 'W1234 County Hwy CO', '9200 State Road MO', '7100 County Road OR', '1200 County Rd AL',
  '6400 Highway MS', '55 Highway DE', 'N8765 County Highway Double E', '12 Concession Rd ON', '12 Elm Ct', '12 ELM CT', '40 Via La', '40 VIA LA',
  '9 Paseo Del Or', '18 Walk In', '77 Big Al', '219 E Michigan', '300 Indiana', '812 Washington Ave', '1600 Pennsylvania Ave NW', '500 Delaware',
  '5 US Highway 31 N', '5 Highway 40 Business', '34500 M-43', '100 N St Clair', '100 St Clair Ave W', '100 W Court Square', '100 N Terrace Park Blvd',
  '300 Old Mill Court Dr', '123 1/2 Main St', '100 Court St Rear', '5 Union Square Mall', '1211 Avenue of the Americas',
  '1234 Boul St-Laurent', '1234 Rue St Denis O', '45 Chemin Du Lac', '100 King St W', '5700 Yonge St, Unit 200', '800 5 Ave SW', '10220 104 Ave NW',
];

test('a street that ends like a state is a street, on every form', () => {
  const grandRapids = { city: 'Grand Rapids', state: 'MI', zip: '49505' };
  for (const address of STREETS) {
    const want = { address, ...grandRapids };
    assert.deepEqual(settleAddress(want), want, address);
    assert.deepEqual(splitTypedAddress(address, grandRapids), want, address);
    assert.deepEqual(settleAddress(parts(address)), { problem: CITY_NEEDED }, address);
    for (const line of [`${address}, Grand Rapids, MI 49505`, `${address}, Grand Rapids MI 49505, USA`]) {
      assert.deepEqual(splitTypedAddress(line, onFile), want, line);
      assert.deepEqual(settleAddress(parts(line)), want, line);
    }
  }
});

test('the city, state and ZIP on file may be repeated after the street, with or without commas', () => {
  const grandRapids = { city: 'Grand Rapids', state: 'MI', zip: '49505' };
  const want = { address: '1400 Monroe Ave NE', ...grandRapids };
  for (const tail of [
    ' 49505', ', 49505', ', MI', ', MI 49505', ' Grand Rapids', ', Grand Rapids', ' Grand Rapids 49505', ', Grand Rapids 49505',
    ' Grand Rapids MI 49505', ' Grand Rapids, MI 49505',
  ]) {
    const line = want.address + tail;
    assert.deepEqual(splitTypedAddress(line, grandRapids), want, line);
    assert.deepEqual(settleAddress({ ...grandRapids, address: line }), want, line);
  }
  assert.deepEqual(settleAddress(parts('5 Oak St, MI 48083', 'Troy', 'MI')), parts('5 Oak St', 'Troy', 'MI', '48083'));
  assert.deepEqual(settleAddress(parts('5 Oak St, OH', 'Troy', 'MI')), { problem: ADDRESS_MISMATCH });
  for (const zip of ['(', '4[', '*', '\\']) assert.equal((settleAddress(parts('5 Oak St', 'Troy', 'MI', zip)) as any).address, '5 Oak St'); // typed halfway
  assert.deepEqual(settleAddress(parts('12 Elm Ct 06010', 'Bristol', 'CT')), parts('12 Elm Ct', 'Bristol', 'CT', '06010'));
});

test('a state that is also a street ending is the state after a city', () => {
  for (const [line, city, state, zip] of [
    ['5 Oak St, Lincoln, NE 68508', 'Lincoln', 'NE', '68508'], ['5 Oak St, Lincoln NE 68508', 'Lincoln', 'NE', '68508'],
    ['5 Oak St, Lincoln, NE', 'Lincoln', 'NE', ''], ['5 Oak St, Lincoln NE', 'Lincoln', 'NE', ''],
    ['5 Oak St, Hartford CT', 'Hartford', 'CT', ''], ['5 Oak St, New Orleans LA 70112', 'New Orleans', 'LA', '70112'],
    ['5 Oak St, Denver CO', 'Denver', 'CO', ''], ['5 Oak St, Portland, OR', 'Portland', 'OR', ''],
    ['5 Oak St, North East, PA 16428', 'North East', 'PA', '16428'], ['5 Oak St, Bay St. Louis, MS 39520', 'Bay St. Louis', 'MS', '39520'],
    ['5 Oak St, St Louis MO 63101', 'St Louis', 'MO', '63101'], ['5 Oak St, College Place WA 99324', 'College Place', 'WA', '99324'],
    ['5 Oak St, Grand Haven Michigan', 'Grand Haven', 'MI', ''], ['5 Oak St, Ottawa ON K2P 2K8', 'Ottawa', 'ON', 'K2P 2K8'],
    ['5 Oak St, Terrace BC V8G 1A1', 'Terrace', 'BC', 'V8G 1A1'], ['5 Oak St, Calgary, AB', 'Calgary', 'AB', ''],
  ]) {
    assert.deepEqual(splitTypedAddress(line, onFile), parts('5 Oak St', city, state, zip), line);
    assert.deepEqual(settleAddress(parts(line)), parts('5 Oak St', city, state, zip), line);
  }
  assert.deepEqual(splitTypedAddress('100 Main St NE, Omaha NE 68102', onFile), parts('100 Main St NE', 'Omaha', 'NE', '68102'));
  assert.deepEqual(splitTypedAddress('County Road PA, Antigo, WI 54409', onFile), parts('County Road PA', 'Antigo', 'WI', '54409'));
});

test('a line that may name another city is never saved under the one on file', () => {
  for (const line of [
    '5 Oak St Grand Rapids MI 49503', '5 Oak St Grand Rapids, MI 49503', '5 Oak St, Grand Rapids', '5 Oak St Grand Rapids',
    '5 Oak St Grand Rapids Michigan', '5 Oak St, Grand Rapids 49503', '5 Oak St Grand Rapids MI', '1400 Monroe Ave NE Grand Rapids',
    '1400 Monroe Ave NE 49505', '5 Oak St East Lansing', '5 Oak St South Haven', '5 Oak St St Joseph', '5 Oak St El Paso', 'County Hall, County Road PA', '5 Oak St, MI 49503', 'Grand Rapids, MI', '  ',
  ]) assert.equal(splitTypedAddress(line, onFile), null, line);
  assert.equal(splitTypedAddress('123 Main St', none), null);
});

test('a town after a numbered road or a PO box, without a comma, is asked about', () => {
  for (const street of ['47000 M-40', '47000 m-40', '100 US-131 Business', '5 US Highway 31 N', '62000 County Road 681', '500 MI-43', 'PO Box 12', 'P.O. Box 12', '100 Route 9W', '55 Road 40', '100 U.S. 12']) {
    for (const town of ['Lawton', 'South Haven', 'Three Rivers', 'Battle Creek', 'Park Rapids', 'Lawton MI', 'lawton mi']) {
      assert.equal(splitTypedAddress(`${street} ${town}`, onFile), null, `${street} ${town}`);
    }
    for (const tail of ['', ' Paw Paw', ' Paw Paw 49079', ', Paw Paw', ' Paw Paw MI 49079']) {
      assert.deepEqual(splitTypedAddress(street + tail, onFile), { address: street, ...onFile }, street + tail);
    }
    assert.deepEqual(splitTypedAddress(`${street}, Lawton, MI 49065`, onFile), parts(street, 'Lawton', 'MI', '49065'), street);
    // With boxes for the city there is nothing to guess: the line stays as typed.
    assert.deepEqual(settleAddress(parts(`${street} Lawton`, 'Paw Paw', 'MI')), parts(`${street} Lawton`, 'Paw Paw', 'MI'), street);
  }
  assert.equal(splitTypedAddress('5 Highway 97 100 Mile House', onFile), null);
  for (const address of [
    '34500 M-43 E', '100 US-131 BR', '100 US 131 Business N', '5 Highway 40 Suite B', '100 Highway 9 W Unit 3', '50 CR 652 Rear', '100 Highway 5 Garage',
    '200 I-94 Business Loop E', '200 S Interstate 35 Frontage Rd', '200 S Interstate 35 North Fwy', '100 Hwy 17 Bypass N', '4000 FM 1960 Rd W',
    '100 Route 66 Casino Blvd', '100 Highway 5 and Main', '100 M-40 & Main', '100 Highway 9 Truck Stop', '100 Highway 9 Business Park', '100 Route 132 Est',
    'PO Box 12 Station A', 'RR 2 Box 15', '100 County Road 12 Lot A', '100 Road 40 NW', '100 Oak St B-12 Upstairs', '100 M-40 #4', '14 Mile Rd', '200 8 Mile Rd W',
  ]) assert.deepEqual(splitTypedAddress(address, onFile), { address, ...onFile }, address);
});

test('a town named like a part of the street is a city in its own state', () => {
  for (const [line, address, city, state, zip] of [
    ['5 Oak St, West, TX 76691', '5 Oak St', 'West', 'TX', '76691'], ['5 Oak St, West TX', '5 Oak St', 'West', 'TX', ''],
    ['5 Oak St, Suite 4, West, Texas 76691', '5 Oak St, Suite 4', 'West', 'TX', '76691'], ['5 Oak St, Hall, NY 14463', '5 Oak St', 'Hall', 'NY', '14463'],
    ['5 Birch Ave, 100 Mile House, BC V0K 2E0', '5 Birch Ave', '100 Mile House', 'BC', 'V0K 2E0'],
    ['5 Birch Ave, 100 Mile House, British Columbia', '5 Birch Ave', '100 Mile House', 'BC', ''], ['5 Oak St, North, SC 29112', '5 Oak St', 'North', 'SC', '29112'],
    ['5 Oak St, 3 Rivers, MI 49093', '5 Oak St', '3 Rivers', 'MI', '49093'],
  ]) {
    assert.deepEqual(splitTypedAddress(line, onFile), parts(address, city, state, zip), line);
    assert.deepEqual(settleAddress(parts(line)), parts(address, city, state, zip), line);
  }
  assert.deepEqual(splitTypedAddress('5 Oak St West TX 76691', { city: 'West', state: 'TX', zip: '' }), parts('5 Oak St', 'West', 'TX', '76691'));
  assert.equal(splitTypedAddress('5 Birch Ave, 100 Mile House', { city: 'Vancouver', state: 'BC', zip: '' }), null);
  for (const address of ['5 Oak St, West', '5 Oak St, Hall', '5 Oak St, Hall B', '5 Oak St, Suite 100']) {
    assert.deepEqual(splitTypedAddress(address, onFile), { address, ...onFile }, address);
    assert.deepEqual(splitTypedAddress(`${address}, MI 49079`, onFile), { address, ...onFile }, address);
  }
});

test('states may be abbreviated with dots, or typed in small letters after a well-known city', () => {
  for (const [end, city, state, zip] of [
    ['Detroit, Mich.', 'Detroit', 'MI', ''], ['Detroit Mich. 48201', 'Detroit', 'MI', '48201'], ['Detroit, Mich', 'Detroit', 'MI', ''],
    ['Washington, D.C. 20001', 'Washington', 'DC', '20001'], ['Washington D.C.', 'Washington', 'DC', ''], ['Washington, D. C.', 'Washington', 'DC', ''],
    ['Albany, N.Y. 12207', 'Albany', 'NY', '12207'], ['Charleston, W. Va. 25301', 'Charleston', 'WV', '25301'], ['Hazleton Pa.', 'Hazleton', 'PA', ''],
    ['Los Angeles, Calif., USA', 'Los Angeles', 'CA', ''], ['Toronto, Ont. M5V 2T6', 'Toronto', 'ON', 'M5V 2T6'], ['Omaha, Neb. 68102', 'Omaha', 'NE', '68102'],
    ['denver co', 'denver', 'CO', ''], ['denver co 80202', 'denver', 'CO', '80202'], ['portland or', 'portland', 'OR', ''], ['omaha ne', 'omaha', 'NE', ''],
  ]) {
    for (const address of ['5 Oak St', '1400 Monroe Ave NE']) {
      assert.deepEqual(splitTypedAddress(`${address}, ${end}`, onFile), parts(address, city, state, zip), end);
      assert.deepEqual(settleAddress(parts(`${address}, ${end}`)), parts(address, city, state, zip), end);
    }
  }
  const denver = { city: 'Denver', state: 'CO', zip: '80202' };
  assert.deepEqual(settleAddress({ address: '5 oak st denver co', ...denver }), { address: '5 oak st', ...denver });
  assert.deepEqual(settleAddress(parts('5 Oak St, Detroit, MI', 'Detroit', 'Mich.')), parts('5 Oak St', 'Detroit', 'Mich.'));
  for (const line of ['5 oak st, big store co', '5 oak st, walk in', '5 Oak St, Car Wash', '5 oak st, mom & pa']) {
    assert.deepEqual(settleAddress({ address: line, ...denver }), { address: line, ...denver }, line);
  }
  for (const address of ['1400 Monroe Ave N.E.', '1400 old lincoln ne', '40 Via La.', '12 Elm Ct.', '5 Calle Del', '100 Old Penn', '100 Miss Ellie Dr']) {
    assert.deepEqual(splitTypedAddress(address, { city: 'Lincoln', state: 'NE', zip: '68508' }), { address, city: 'Lincoln', state: 'NE', zip: '68508' }, address);
  }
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

test('a street named after a state keeps its name when only the ZIP code follows', () => {
  const pawPaw = { city: 'Paw Paw', state: 'MI', zip: '49079' };
  for (const street of ['219 E Michigan', '219 E Mich', '219 Michigan', '12 N. Michigan']) {
    assert.deepEqual(splitTypedAddress(`${street} 49079`, pawPaw), { address: street, ...pawPaw }, street);
    assert.deepEqual(settleAddress({ address: `${street} 49079`, ...pawPaw }), { address: street, ...pawPaw }, street);
  }
  assert.deepEqual(splitTypedAddress('219 E Main Michigan 49079', pawPaw), { address: '219 E Main', ...pawPaw });
  assert.deepEqual(splitTypedAddress('219 E Michigan Ave, Paw Paw, Michigan 49079', pawPaw), { address: '219 E Michigan Ave', city: 'Paw Paw', state: 'MI', zip: '49079' });
});
