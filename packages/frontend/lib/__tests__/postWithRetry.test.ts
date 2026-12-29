/**
 * postWithRetry with isDone: a call whose answer got lost is not made again if it had worked.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import api, { postWithRetry } from '../api';

test('it looks before each repeat, and a look that fails counts as a try', async () => {
  for (const [looks, want] of [
    [[true], 1],
    [[false, true], 2],
    [['offline', true], 1],
    [['offline', 'offline'], 1],
  ] as const) {
    let posts = 0;
    let looked = 0;
    const post = api.post;
    api.post = (async () => {
      posts++;
      throw new Error('Network Error');
    }) as typeof api.post;
    const send = postWithRetry('/items/1/photos', {}, undefined, 2, [0, 0], async () => {
      const answer = looks[looked++];
      if (answer === 'offline') throw new Error('Network Error');
      return answer;
    });
    if (looks.includes(true as never)) await send;
    else await assert.rejects(send, /Network Error/);
    api.post = post;
    assert.equal(posts, want, looks.join());
  }
});
