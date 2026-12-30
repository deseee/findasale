/**
 * The row with the filter panel and the results doesn't get shorter than what is on the screen when fewer results come
 * in, so the page isn't scrolled up under the pointer.
 * Run: npm test   (node:test through tsx)
 */
import { newRoot } from './fixtures/miniDom';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot } from 'react-dom/client';
import HeldRow from '../../components/HeldRow';

const act = (React as any).act as (run: () => unknown) => Promise<void>;
const [ABOVE, FOOTER, SCREEN, HEADER] = [300, 500, 900, 80];

/** A page with the row, its results this high, and a footer. It scrolls as a browser does: never past the end. */
const openPage = async (height: number, sticky = true) => {
  const listeners: Record<string, () => void> = {};
  Object.assign(window, {
    innerHeight: SCREEN,
    addEventListener: (type: string, run: () => void) => { listeners[type] = run; },
    removeEventListener: (type: string) => { delete listeners[type]; },
  });
  let results = height;
  let scroll = 0;
  const container = newRoot();
  const root = createRoot(container as any);
  const render = () => act(() => root.render(React.createElement(HeldRow, { className: 'flex', children: null })));
  await render();
  const row = container.childNodes[0];
  const rowHeight = () => Math.max(results, parseFloat((row.style as any).minHeight) || 0);
  const settle = (to: number) => { scroll = Math.max(0, Math.min(to, ABOVE + rowHeight() + FOOTER - SCREEN)); };
  const box = (size: number, down = 0) => ({ top: ABOVE - scroll + down, height: size, bottom: ABOVE - scroll + down + size });
  // On a wide screen the results stick below the header, as far as the row has room for them
  const moved = () => (sticky ? Math.max(0, Math.min(HEADER - (ABOVE - scroll), rowHeight() - results)) : 0);
  row.getBoundingClientRect = () => box(rowHeight());
  row.lastElementChild = { getBoundingClientRect: () => box(results, moved()) };
  return {
    listeners,
    scrollTo: (to: number) => { settle(to); listeners.scroll(); settle(scroll); },
    /** New results: the row is measured while the old ones are still there. */
    show: async (next: number) => { await render(); results = next; settle(scroll); },
    /** The scroll position, and where the row ends on the screen. Near the end of the page that is what holds the panel. */
    at: () => [scroll, Math.min(SCREEN, box(rowHeight()).bottom)],
    rowHeight,
    resultsTop: () => box(results, moved()).top,
    close: () => act(() => root.unmount()),
  };
};

test('fewer results move nothing, in the middle of the page and at its end', async () => {
  for (const to of [0, 250, 1000, 99999]) {
    const page = await openPage(3000);
    page.scrollTo(to);
    const before = page.at();
    for (const height of [600, 40, 2000, 0]) {
      await page.show(height);
      assert.deepEqual(page.at(), before, `scrolled to ${to}, results of ${height} px`);
    }
  }
});

test('the row keeps no more room than the screen needs, and lets it go when the shopper scrolls up', async () => {
  const page = await openPage(3000);
  await page.show(200);
  assert.equal(page.rowHeight(), SCREEN - ABOVE); // at the top of the page
  await page.show(3000);
  page.scrollTo(2000);
  await page.show(200);
  assert.equal(page.rowHeight(), 2000 + SCREEN - ABOVE);
  page.scrollTo(400);
  assert.equal(page.rowHeight(), 400 + SCREEN - ABOVE);
  assert.equal(page.at()[0], 400);
});

test('scrolling up never throws the results about, whatever their height', async () => {
  for (const height of [200, 700, 1400, 2400]) {
    const page = await openPage(2500);
    page.scrollTo(99999);
    await page.show(height);
    for (let to = page.at()[0]; to > 0; to -= 20) {
      const before = page.resultsTop();
      page.scrollTo(to - 20);
      const step = page.resultsTop() - before;
      assert.ok(step >= 0 && step <= 20, `${height} px of results moved ${step} px at ${to}`);
      await page.show(height); // the page is drawn again with nothing new
      assert.equal(page.resultsTop(), before + step);
    }
  }
});

test('more results take the room they need', async () => {
  const page = await openPage(100);
  await page.show(3000);
  assert.equal(page.rowHeight(), 3000);
});

test('it stops listening when the page goes', async () => {
  const page = await openPage(100);
  assert.deepEqual(Object.keys(page.listeners).sort(), ['resize', 'scroll']);
  await page.close();
  assert.deepEqual(Object.keys(page.listeners), []);
});
