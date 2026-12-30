/**
 * A list that is asked for again before the first answer is there: the later question wins, whatever comes back first.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { newestRequest } from '../newestRequest';

test('an older answer never overwrites a newer one, and only the newest ends the loading', async () => {
  const nextRequest = newestRequest();
  let shown = '';
  let loading = false;
  const load = async (answer: Promise<string>) => {
    const isNewest = nextRequest();
    loading = true;
    try {
      const text = await answer;
      if (!isNewest()) return;
      shown = text;
    } catch {
      if (isNewest()) shown = 'failed';
    } finally {
      if (isNewest()) loading = false;
    }
  };
  let answerOld!: (text: string) => void;
  let failOlder!: (error: Error) => void;
  const older = load(new Promise((_, reject) => { failOlder = reject; }));
  const old = load(new Promise((resolve) => { answerOld = resolve; }));
  let answerNew!: (text: string) => void;
  const latest = load(new Promise((resolve) => { answerNew = resolve; }));
  failOlder(new Error('late'));
  await older;
  assert.deepEqual([shown, loading], ['', true]);
  answerNew('new');
  await latest;
  answerOld('old');
  await old;
  assert.deepEqual([shown, loading], ['new', false]);
});

test('each list counts for itself', () => {
  const [one, other] = [newestRequest(), newestRequest()];
  const isNewest = one();
  other();
  assert.equal(isNewest(), true);
});

test('the admin lists drop an answer that was overtaken, a failure too', () => {
  for (const page of ['items', 'sales', 'users']) {
    const source = readFileSync(`${__dirname}/../../pages/admin/${page}.tsx`, 'utf8');
    const load = source.slice(source.indexOf('const isNewest = nextRequest();'), source.indexOf('setLoading(false);') + 20);
    assert.match(load, /await api\.get\(.*\);\s+if \(!isNewest\(\)\) return;/, page);
    assert.match(load, /catch \(err\) \{\s+if \(!isNewest\(\)\) return;/, page);
    assert.match(load, /finally \{\s+if \(isNewest\(\)\) setLoading\(false\);/, page);
  }
});
