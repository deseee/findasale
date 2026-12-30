/**
 * What January 1 does to a rank, as members read it. The guild primer and the FAQ said everyone drops one tier and has
 * their XP reset, after the job had stopped doing that. Nothing on January 1 changes a rank or XP; the season board
 * and the scout board start over.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import RankHeroSection from '../../components/RankHeroSection';
import { getGuideBySlug } from '../../data/guides';

(globalThis as any).React = React; // the .tsx files get the classic JSX transform here
const root = path.join(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

function sources(dir: string): string[] {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(file);
    return /\.(tsx?|html)$/.test(e.name) ? [file] : [];
  });
}

test('no page, component or guide says a rank or XP is lowered, reset or has to be earned again', () => {
  const files = ['pages', 'components', 'data/guides', 'lib', 'public'].flatMap(sources);
  assert.ok(files.length > 400, String(files.length));
  for (const file of files) {
    const text = read(file);
    for (const claim of [/drops? (one|a) (tier|rank)/i, /annual reset|January reset/i, /soft floor/i, /re-qualify (after|and it)|next time you re-qualify/i, /XP resets to/i, /while active Grandmaster/i]) {
      assert.doesNotMatch(text, claim, file);
    }
  }
});

test('the primer, the FAQ and both guides say a member keeps rank and XP on January 1', () => {
  assert.match(read('pages/shopper/guild-primer.tsx'), /q: 'Can I lose my rank\?',\s*a: 'No\. .*on January 1 your rank and your XP stay exactly as they were/);
  assert.match(read('pages/faq.tsx'), /What happens to my rank each year\?[\s\S]{0,80}Nothing\. You keep your rank and your XP on January 1st/);
  for (const slug of ['how-ranks-work', 'leaderboard-and-league']) {
    assert.match(getGuideBySlug(slug)!.body, /On January 1 your rank and your XP stay exactly as they were|January 1\?\*\*\nNo\. Your rank and your XP stay exactly as they were/, slug);
  }
});

test('wherever a rank is said to be kept, the one exception stands next to it: a purchase that was refunded or charged back', () => {
  const kept = /Spending XP lowers your balance, not your rank[^\n]*refunded or charged back: that XP goes back, and so does a rank that only it reached\./i;
  assert.match(read('pages/shopper/guild-primer.tsx'), kept);
  assert.match(read('pages/faq.tsx'), kept);
  assert.match(getGuideBySlug('how-ranks-work')!.body, kept);
  for (const file of ['pages', 'components', 'data/guides', 'lib'].flatMap(sources)) {
    assert.doesNotMatch(read(file), /ranks? (is|are) permanent|rank never goes down|no way to lose a rank/i, file);
  }
});

test('Hunt Pass speeds up almost every action, never every one', () => {
  for (const file of ['pages', 'components', 'data/guides'].flatMap(sources)) {
    assert.doesNotMatch(read(file), /1\.5\s?[x×][^.\n<]{0,30} on (every action|all actions|everything)/i, file);
  }
});

test('the rank card counts earned XP toward the rank after the one held', () => {
  const text = renderToStaticMarkup(React.createElement(RankHeroSection, { rank: 'RANGER', rankXp: 2100, xpToNext: 5000 })).replace(/<[^>]+>/g, ' ');
  assert.match(text, /Ranger Explorer/);
  assert.match(text, /2,900 XP to\s+Sage/);
  assert.match(text, /2,100 \/ 5,000 XP/);
});
