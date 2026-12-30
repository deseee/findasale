import { test } from 'node:test';
import assert from 'node:assert/strict';
import { saveSale } from '../saveSale';

const body = { title: 'T', address: '9 Elm St', city: 'Troy', state: 'MI', zip: '48083', lat: null, lng: null };
const { lat: _lat, lng: _lng, ...noPin } = body;

/** `old`: the server from before a null position was allowed. It keeps the position it has. */
function server(old: boolean, lookup: () => any = () => ({ lat: 1, lng: 2 })) {
  const calls: any[] = [];
  return {
    calls,
    put: async (url: string, sent: any) => {
      calls.push(['put', url, sent]);
      if (old && sent.lat === null) {
        throw { response: { status: 400, data: { message: 'Validation error', errors: [{ path: ['lat'], message: 'Expected number' }] } } };
      }
      return { data: { id: 's1', lat: sent.lat ?? (old ? 42 : null) } };
    },
    get: async (url: string, config: any) => {
      calls.push(['get', url, config.params]);
      return { data: lookup() };
    },
  };
}

test('the server of today is sent the null position, once', async () => {
  const api = server(false);
  assert.equal((await saveSale(api, 's1', body)).oldPinKept, false);
  assert.deepEqual(api.calls, [['put', '/sales/s1', body]]);
});

test('a server that refuses it gets the address with the position looked up here', async () => {
  const api = server(true);
  assert.deepEqual(await saveSale(api, 's1', body), { data: { id: 's1', lat: 1 }, oldPinKept: false });
  const { title: _title, ...address } = noPin;
  assert.deepEqual(api.calls.slice(1), [['get', '/geocode', address], ['put', '/sales/s1', { ...noPin, lat: 1, lng: 2 }]]);
});

test('the address is saved also when it is not found, and the organizer hears that the map may be old', async () => {
  for (const lookup of [() => ({ suggestions: [] }), () => { throw new Error('busy'); }]) {
    const api = server(true, lookup);
    assert.equal((await saveSale(api, 's1', body)).oldPinKept, true);
    assert.deepEqual(api.calls[2], ['put', '/sales/s1', noPin]);
  }
  const api = server(true);
  await saveSale(api, 's1', { ...body, city: '' });
  assert.deepEqual(api.calls.map((c) => c[0]), ['put', 'put']); // nothing to look up yet
});

test('any other refusal is passed on, and nothing is sent twice', async () => {
  for (const response of [{ status: 400, data: { errors: [{ path: ['title'] }] } }, { status: 403, data: {} }, undefined]) {
    let puts = 0;
    await assert.rejects(saveSale({ put: async () => { puts += 1; throw { response }; }, get: async () => ({ data: {} }) }, 's1', body));
    assert.equal(puts, 1);
  }
});
