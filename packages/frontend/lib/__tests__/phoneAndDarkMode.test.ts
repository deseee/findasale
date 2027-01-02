/**
 * Two pages as a phone and dark mode show them: the tabs and badges of the leaderboard were wider than the screen, and the
 * section picked in the organizer guide was dark red on dark (contrast 1.89).
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from '../../components/AuthContext';
import { colour, colors, contrast, rgb } from './fixtures/contrast';

(globalThis as any).React = React; // the .tsx files get the classic JSX transform here
const Leaderboard = require('../../pages/leaderboard.tsx').default;
const Guide = require('../../pages/guide.tsx').default;

const classes = (tag: string) => (/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(' ');

test('the leaderboard fits a phone: three equal tabs, and badges on a line of their own', () => {
  const badges = [1, 2, 3].map((n) => ({ id: `b${n}`, name: `Badge ${n}` }));
  const shopper = { rank: 1, userId: 'k1', name: 'Bartholomew K.', score: 12345, explorerRank: 'GRANDMASTER', badges };
  const page = React.createElement(Leaderboard, { initialShoppers: [shopper], initialOrganizers: [], initialScouts: [], initialScoutSeason: '', initialScoutResetDate: '' });
  const html = renderToStaticMarkup(React.createElement(QueryClientProvider, { client: new QueryClient() }, React.createElement(AuthProvider, null, page)));

  const tabs = /<div class="([^"]*)"><button[^>]*>Top Shoppers/.exec(html)!;
  assert.ok(tabs[1].split(' ').includes('grid-cols-3'), tabs[1]);
  const buttons = html.match(/<button[^>]*>(?=Top Shoppers|Top Organizers|Scout Leaderboard)/g)!;
  assert.equal(buttons.length, 3);
  // A third of a 320px phone is 96px, and "Leaderboard" in small letters takes about 85 of it.
  for (const button of buttons) for (const name of ['min-w-0', 'px-1', 'text-sm']) assert.ok(classes(button).includes(name), button);

  const row = html.slice(html.lastIndexOf('<div class="flex flex-wrap', html.indexOf('Bartholomew')));
  assert.ok(classes(row).includes('flex-wrap'), row.slice(0, 200));
  const medals = /<div class="([^"]*)"><div title="Badge 1"/.exec(row)!;
  assert.ok(medals[1].split(' ').includes('w-full'), medals[1]);
});

// ── contrast ──

test('the section picked in the guide can be read in both modes', () => {
  const html = renderToStaticMarkup(React.createElement(Guide));
  const picked = html.match(/<button[^>]*font-semibold[^>]*>/g)!;
  assert.equal(picked.length, 1);
  const names = classes(picked[0]);
  for (const [dark, page] of [[false, '#ffffff'], [true, colors.gray[800]]] as const) {
    const ground = colour(names, 'bg', dark, rgb(page));
    const ratio = contrast(colour(names, 'text', dark, ground), ground);
    assert.ok(ratio >= 4.5, `${dark ? 'dark' : 'light'}: ${ratio.toFixed(2)}`);
  }
});

test('nor is it copied anywhere else without a colour for dark mode', () => {
  const root = path.join(__dirname, '../..');
  const files = ['pages', 'components'].flatMap((dir) =>
    (fs.readdirSync(path.join(root, dir), { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx')).map((f) => path.join(root, dir, f)));
  const wrong = files.flatMap((f) =>
    (fs.readFileSync(f, 'utf8').match(/(["'])[^"'\n]*dark:bg-amber-900\/\d+[^"'\n]*\1/g) ?? []).filter((c) => /[" ']text-amber-[78]00\b/.test(c) && !/dark:text-/.test(c)).map((c) => `${path.relative(root, f)}: ${c}`));
  assert.deepEqual(wrong, []);
});
