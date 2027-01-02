/**
 * Photo search results go when someone else is here (hooks/usePhotoResults), and so does an answer still on its way.
 * Run: npm test   (node:test through tsx)
 */
import { newRoot } from './fixtures/miniDom';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient } from '@tanstack/react-query';
import { forgetAnswers } from '../sessionAnswers';
import { usePhotoResults } from '../../hooks/usePhotoResults';

const act = (React as any).act as (run: () => unknown) => Promise<void>;
const HERE = typeof __dirname !== 'undefined' ? __dirname : path.join(process.cwd(), 'lib', '__tests__');

const open = async (person: string | null, loading = false) => {
  let shown!: ReturnType<typeof usePhotoResults<string>>;
  const Page = (props: { person: string | null; loading: boolean }) => {
    shown = usePhotoResults<string>(props.person, props.loading);
    return null;
  };
  const root = createRoot(newRoot() as any);
  const draw = (next: string | null, nextLoading = false) =>
    act(() => root.render(React.createElement(Page, { person: next, loading: nextLoading })));
  await draw(person, loading);
  return {
    draw,
    results: () => shown.results,
    /** What a press on the photo button holds on to until its answer is there. */
    ask: () => shown.show,
    answer: (show: (found: string) => void, found: string) => act(() => show(found)),
    close: () => act(() => root.unmount()),
  };
};

test('results stay while the same person is here', async () => {
  const page = await open('ann');
  await page.answer(page.ask(), 'early lamp');
  await page.draw('ann');
  assert.equal(page.results(), 'early lamp');
  await page.close();
});

test('they go when the user changes', async () => {
  for (const next of ['ben', null]) {
    const page = await open('ann');
    await page.answer(page.ask(), 'early lamp');
    await page.draw(next);
    assert.equal(page.results(), null);
    await page.answer(page.ask(), 'a lamp'); // the next person can search
    assert.equal(page.results(), 'a lamp');
    await page.close();
  }
});

test('they go when the session ends in another tab, before the page knows of another user', async () => {
  const page = await open('ann');
  const client = new QueryClient();
  await page.answer(page.ask(), 'early lamp');
  await act(() => forgetAnswers(client)); // what _app.tsx does for every end of a session
  assert.equal(page.results(), null);
  await page.close();
  forgetAnswers(client); // a page that is gone is not called any more
});

test('an answer that was on its way when the person changed is never shown', async () => {
  const page = await open('ann');
  const asked = page.ask();
  await page.draw(null);
  await page.answer(asked, 'early lamp');
  assert.equal(page.results(), null);
  await page.close();
});

test('the session that becomes known while the page opens is no change of person', async () => {
  const page = await open(null, true);
  await page.answer(page.ask(), 'early lamp');
  await page.draw('ann');
  assert.equal(page.results(), 'early lamp');
  await page.close();
});

test('the search page keeps its photo results there', () => {
  const page = fs.readFileSync(path.resolve(HERE, '..', '..', 'pages/search.tsx'), 'utf8');
  assert.match(page, /usePhotoResults<VisualSearchData>\(user\?\.id \?\? null, sessionLoading\)/);
  assert.doesNotMatch(page, /setVisualResults/);
});
