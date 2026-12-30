import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../../pages/api/revalidate';

/** What the page server is asked to make again for this body. */
async function asked(body: unknown) {
  process.env.REVALIDATE_SECRET = 'secret';
  const calls: unknown[][] = [];
  const res: any = {
    status: (code: number) => { res.code = code; return res; },
    json: (answer: unknown) => { res.body = answer; return res; },
    setHeader: () => res,
    revalidate: async (...args: unknown[]) => { calls.push(args); },
  };
  await handler({ method: 'POST', query: { secret: 'secret' }, headers: {}, body } as any, res);
  assert.equal(res.code, 200);
  return calls;
}

test('a later batch leaves item pages that nobody opened alone, and only those', async () => {
  assert.deepEqual(await asked({ paths: ['/items/a', '/sales/s', '/tags/items'], onlyGenerated: true }), [
    ['/items/a', { unstable_onlyGenerated: true }],
    ['/sales/s'],
    ['/tags/items'],
  ]);
});

test('without that flag every page is made again', async () => {
  assert.deepEqual(await asked({ paths: ['/items/a', '/city/paw-paw-mi'] }), [['/items/a'], ['/city/paw-paw-mi']]);
  assert.deepEqual(await asked({ paths: ['/items/a'], onlyGenerated: 'yes' }), [['/items/a']]);
});
