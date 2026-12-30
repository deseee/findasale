/**
 * placeHold: the shopper's location is only asked for when the sale needs it.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { postHold, HoldRequest } from '../placeHold';

const refusal = (code: string) => ({ response: { status: 403, data: { code, message: code } } });
const here = async () => ({ latitude: 42.2, longitude: -85.9, accuracy: 10 });

function server(...answers: Array<unknown>) {
  const sent: HoldRequest[] = [];
  const send = async (body: HoldRequest) => {
    sent.push(body);
    const answer = answers.shift();
    if (answer) throw answer;
  };
  return { sent, send };
}

test('a hold that is taken asks for nothing', async () => {
  const { sent, send } = server();
  await postHold({ itemId: 'i1' }, send, async () => assert.fail('asked for the location'));
  assert.deepEqual(sent, [{ itemId: 'i1' }]);
});

test('a sale that needs the location gets it, once', async () => {
  const { sent, send } = server(refusal('LOCATION_REQUIRED'));
  await postHold({ itemId: 'i1', note: 'Pickup at 3' }, send, here);
  assert.deepEqual(sent[1], { itemId: 'i1', note: 'Pickup at 3', latitude: 42.2, longitude: -85.9 });

  const again = server(refusal('LOCATION_REQUIRED'), refusal('OUT_OF_RANGE'));
  await assert.rejects(postHold({ itemId: 'i1' }, again.send, here), (e: any) => e.response.data.code === 'OUT_OF_RANGE');
  assert.equal(again.sent.length, 2);
});

test('without a location, and for every other refusal, the server message is kept', async () => {
  const none = server(refusal('LOCATION_REQUIRED'));
  await assert.rejects(postHold({ itemId: 'i1' }, none.send, async () => null), (e: any) => e.response.data.code === 'LOCATION_REQUIRED');
  const scan = server(refusal('QR_CHECKIN_REQUIRED'));
  await assert.rejects(postHold({ itemId: 'i1' }, scan.send, here), (e: any) => e.response.data.code === 'QR_CHECKIN_REQUIRED');
  assert.equal(scan.sent.length, 1);
  const sentAlready = server(refusal('LOCATION_REQUIRED'));
  await assert.rejects(postHold({ itemId: 'i1', latitude: 1, longitude: 2 }, sentAlready.send, here));
  assert.equal(sentAlready.sent.length, 1);
});
