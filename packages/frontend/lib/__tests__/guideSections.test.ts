/**
 * /guide in a browser: the # in the address opens that section and scrolls to it. The guides link to its sections that way, and
 * every such link opened the first one. The page is drawn on the server first, which never gets to see the #.
 * Run: npm test   (node:test through tsx)
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';
import Router from 'next/router';
import { guides } from '../../data/guides';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
g.React = React; // the .tsx files get the classic JSX transform here
const GuidePage = require('../../pages/guide.tsx').default;
const fromServer = renderToString(React.createElement(GuidePage)); // before there is a window

const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/guide', pretendToBeVisual: true });
Object.assign(g, { window, document: window.document, self: window, IS_REACT_ACT_ENVIRONMENT: true });
g.IntersectionObserver = window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
const { hydrateRoot } = require('react-dom/client');
const { act } = React as any;

const isShown = (section: any) => !!section && section.classList.contains('block') && !section.classList.contains('hidden');
/** What was scrolled to, if it was on the page by then. */
let scrolled: string[] = [];
window.HTMLElement.prototype.scrollIntoView = function () { if (isShown(this)) scrolled.push(this.id); };

let leave = async () => {};
afterEach(() => leave());

/** Opens the page as the server drew it. Returns what React had to say about that. */
async function visit(hash: string) {
  await leave();
  scrolled = [];
  window.history.replaceState(null, '', `/guide${hash}`);
  const box = window.document.body.appendChild(window.document.createElement('div'));
  box.innerHTML = fromServer;
  const complaints: string[] = [];
  const { error } = console;
  console.error = (...all: unknown[]) => { complaints.push(all.join(' ')); };
  let root: any;
  try {
    await act(async () => { root = hydrateRoot(box, React.createElement(GuidePage), { onRecoverableError: (e: unknown) => complaints.push(String(e)) }); });
  } finally {
    console.error = error;
  }
  leave = async () => { await act(async () => root.unmount()); box.remove(); leave = async () => {}; };
  return complaints;
}
const open = () => Array.from<any>(window.document.querySelectorAll('h2')).map((h) => h.closest('[id]')).filter(isShown).map((s) => s.id);
/** The browser's own way: the address bar, or Back. */
const goTo = (hash: string) => act(async () => {
  window.history.replaceState(null, '', `/guide${hash}`);
  window.dispatchEvent(new window.Event('hashchange'));
});

test('every section the guides and pages link to opens from its link, on the page the server drew', async () => {
  const linked = new Set(guides.flatMap((guide) => Array.from(guide.body.matchAll(/\/guide#([\w-]+)/g), ([, id]) => id)));
  assert.ok(linked.size >= 5, Array.from(linked).join());
  linked.add('before-you-go-live'); // from the FAQ
  for (const id of Array.from(linked)) {
    assert.deepEqual(await visit(`#${id}`), [], id);
    assert.deepEqual(open(), [id]);
    assert.deepEqual(scrolled, [id]);
  }
});

test('without a section, or with one that is not there, it opens at the start and does not scroll', async () => {
  for (const hash of ['', '#', '#no-such-section']) {
    assert.deepEqual(await visit(hash), []);
    assert.deepEqual(open(), ['getting-started'], hash);
    assert.deepEqual(scrolled, []);
  }
});

test('it follows the address while it is open', async () => {
  await visit('');
  await goTo('#zapier-webhooks');
  assert.deepEqual([open(), scrolled], [['zapier-webhooks'], ['zapier-webhooks']]);
  await goTo('#no-such-section');
  assert.deepEqual(open(), ['zapier-webhooks']);
  await goTo('');
  assert.deepEqual([open(), scrolled], [['getting-started'], ['zapier-webhooks']]);

  // A <Link> changes the address without a hashchange.
  window.history.pushState(null, '', '/guide#adding-items');
  await act(async () => { Router.events.emit('hashChangeComplete', '/guide#adding-items', { shallow: false }); });
  assert.deepEqual([open(), scrolled.pop()], [['adding-items'], 'adding-items']);

  // The list next to it still works, and going to the same section again too.
  await act(async () => { Array.from<any>(window.document.querySelectorAll('nav button')).find((b) => /Auction/.test(b.textContent)).click(); });
  assert.deepEqual(open(), ['auction-items']);
  await goTo('#adding-items');
  assert.deepEqual([open(), scrolled.pop()], [['adding-items'], 'adding-items']);
});
