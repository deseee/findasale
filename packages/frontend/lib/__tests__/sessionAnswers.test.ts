/**
 * What one signed-in person loaded is gone once they sign out, and nobody's answer is kept under the wrong person.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { askAgain, forgetAnswers, lookAgainAsMember } from '../sessionAnswers';

const HERE = typeof __dirname !== 'undefined' ? __dirname : path.join(process.cwd(), 'lib', '__tests__');
const read = (p: string) => fs.readFileSync(path.resolve(HERE, '..', '..', p), 'utf8');
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** A server that answers for whoever is signed in. */
const open = () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false, gcTime: Infinity } } });
  const server = { person: 'member' as string, asked: 0 };
  const show = (queryKey: unknown[], extra: Record<string, any> = {}) => {
    const optionsFor = (key: unknown[], more: Record<string, any>) => ({
      queryKey: key,
      queryFn: async () => { server.asked += 1; return `for ${server.person}`; },
      ...more,
    });
    const observer = new QueryObserver<string>(client, optionsFor(queryKey, extra));
    const leave = observer.subscribe(() => undefined);
    return {
      leave,
      seen: () => observer.getCurrentResult(),
      draw: (key: unknown[], more: Record<string, any> = {}) => observer.setOptions(optionsFor(key, more)),
    };
  };
  return { client, server, show };
};

test('signing out empties the store and asks once more for what is on screen', async (t) => {
  const { client, server, show } = open();
  t.after(() => client.clear());
  const page = show(['item', 'i1']);
  const earlier = show(['sale', 's1']);
  await settle();
  earlier.leave();
  assert.equal(page.seen().data, 'for member');

  server.person = 'nobody';
  const since = Date.now() + 1;
  forgetAnswers(client);
  assert.equal(client.getQueryData(['item', 'i1']), undefined);
  assert.equal(client.getQueryCache().find({ queryKey: ['sale', 's1'] }), undefined);
  assert.equal(server.asked, 2); // not before the page has been drawn for the new person

  await askAgain(client, since);
  assert.equal(page.seen().data, 'for nobody');
  assert.equal(server.asked, 3);
  page.leave();
});

test('an answer still on its way at sign-out is never stored', async (t) => {
  const { client, show } = open();
  t.after(() => client.clear());
  let answer!: (value: string) => void;
  const page = show(['item', 'i1'], { queryFn: () => new Promise<string>((resolve) => { answer = resolve; }) });
  await settle();
  forgetAnswers(client);
  answer('for member');
  await settle();
  assert.equal(client.getQueryData(['item', 'i1']), undefined);
  page.leave();
});

test('a list that names the person is asked once, and a switched-off one not at all', async (t) => {
  const { client, server, show } = open();
  t.after(() => client.clear());
  const list = show(['itemSearch', 'member', {}]);
  const favorite = show(['favorite', 'i1']);
  await settle();
  server.asked = 0;
  server.person = 'nobody';
  forgetAnswers(client);
  // The page draws for the visitor: the list has a new key and starts by itself, and favorites need a sign-in
  list.draw(['itemSearch', null, {}]);
  favorite.draw(['favorite', 'i1'], { enabled: false });
  await askAgain(client, Date.now() + 1);
  await settle();
  assert.equal(server.asked, 1);
  assert.equal(client.getQueryData(['itemSearch', null, {}]), 'for nobody');
  assert.equal(client.getQueryData(['favorite', 'i1']), undefined);
  list.leave();
  favorite.leave();
});

test('the public list a page was served with comes back at sign-out', async (t) => {
  const { client, show } = open();
  t.after(() => client.clear());
  const page = show(['category-items', 'tools', '', null], { initialData: 'public list' });
  await client.refetchQueries({ queryKey: ['category-items'] });
  assert.equal(page.seen().data, 'for member');
  forgetAnswers(client);
  assert.equal(client.getQueryData(['category-items', 'tools', '', null]), 'public list');
  page.leave();
});

test('after a renewed sign-in the item page looks again', async (t) => {
  const { client, server, show } = open();
  t.after(() => client.clear());
  server.person = 'nobody';
  const page = show(['item', 'i1'], {
    queryFn: async () => {
      if (server.person === 'nobody') throw new Error('not found');
      return 'early item';
    },
  });
  await settle();
  server.person = 'member';
  lookAgainAsMember(client);
  await settle();
  assert.equal(page.seen().data, 'early item');
  page.leave();
});

test('sign-in, sign-out and an ended session all empty the store, before the person changes', () => {
  const auth = read('components/AuthContext.tsx');
  const between = (from: string, to: string) => auth.slice(auth.indexOf(from), auth.indexOf(to));
  for (const part of [between('const login = useCallback', 'const logout = useCallback'), between('const logout = useCallback', 'const updateUser')]) {
    assert.ok(part.indexOf('onPersonChange?.()') > 0);
    assert.ok(part.indexOf('onPersonChange?.()') < part.indexOf('setUser('));
  }
  assert.match(auth, /addEventListener\(SESSION_ENDED_EVENT, onEnded\)/);
  const interceptor = read('lib/api.ts').split('// Add a response interceptor')[1];
  assert.doesNotMatch(interceptor, /clearSessionMarker\(\)/); // endSession() also tells the page
});

test('lists that open items early wait until it is known who is asking', () => {
  for (const file of ['pages/search.tsx', 'hooks/useItemSearch.ts', 'pages/surprise-me.tsx', 'pages/categories/[category].tsx', 'pages/index.tsx']) {
    assert.match(read(file), /enabled: [^\n]*!sessionLoading/, file);
  }
});
