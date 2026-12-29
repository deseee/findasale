import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locateTypedAddress, splitTypedAddress, TYPED_ADDRESS_HINT } from '../typedAddress';

const none = { city: '', state: '', zip: '' };
const onFile = { city: 'Paw Paw', state: 'MI', zip: '49079' };

test('a full line is split, whatever was on file', () => {
  const want = { address: '123 Main St', city: 'Grand Rapids', state: 'MI', zip: '49503' };
  for (const line of ['123 Main St, Grand Rapids, MI 49503', ' 123 Main St,Grand Rapids , mi 49503, USA', '123 Main St, Grand Rapids, MI 49503 US']) {
    assert.deepEqual(splitTypedAddress(line, onFile), want);
  }
  assert.deepEqual(splitTypedAddress('123 Main St, Suite 4, Grand Rapids, MI', none), { address: '123 Main St, Suite 4', city: 'Grand Rapids', state: 'MI', zip: '' });
  assert.deepEqual(splitTypedAddress('1 King St, Hope, BC V0X 1L0, Canada', none), { address: '1 King St', city: 'Hope', state: 'BC', zip: 'V0X 1L0' });
});

test('a street alone keeps the city on file, and is refused without one', () => {
  assert.deepEqual(splitTypedAddress('123 Main St Unit 4', onFile), { address: '123 Main St Unit 4', ...onFile });
  assert.equal(splitTypedAddress('123 Main St', none), null);
  assert.equal(splitTypedAddress('  ', onFile), null);
  assert.equal(splitTypedAddress('Grand Rapids, MI', onFile), null);
});

test('the lookup gives a position, or says what is wrong', async () => {
  const line = '123 Main St, Grand Rapids, MI 49503';
  assert.deepEqual(await locateTypedAddress(line, none, async (url, { params }) => {
    assert.deepEqual([url, params.city], ['/geocode', 'Grand Rapids']);
    return { data: { lat: 42.9, lng: -85.6 } };
  }), { address: '123 Main St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: 42.9, lng: -85.6 });

  const failing = (status: number) => async () => { throw { response: { status } }; };
  assert.match((await locateTypedAddress(line, none, failing(404)) as any).problem, /couldn't find/);
  assert.match((await locateTypedAddress(line, none, failing(500)) as any).problem, /busy/);
  assert.deepEqual(await locateTypedAddress('123 Main St', none, failing(500)), { problem: TYPED_ADDRESS_HINT });
});
