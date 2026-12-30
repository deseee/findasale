/** A saved page never outlives the moment a held item opens, and the page itself never says that one exists. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheSecondsUntil } from '../seo/pageCacheTime';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const inSeconds = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

test('stops just after the item opens', () => {
  assert.equal(cacheSecondsUntil(inSeconds(3600), 86400, 60, NOW), 3610);
});

test('never longer than the page normally lives, never shorter than the floor', () => {
  assert.equal(cacheSecondsUntil(inSeconds(200000), 86400, 60, NOW), 86400);
  assert.equal(cacheSecondsUntil(inSeconds(5), 86400, 60, NOW), 60);
  assert.equal(cacheSecondsUntil(inSeconds(-500), 86400, 60, NOW), 60);
});

test('no time, or not a time: the normal cache time', () => {
  for (const nothing of [undefined, null, '', 'soon', 5]) assert.equal(cacheSecondsUntil(nothing, 604800, 300, NOW), 604800);
});

test('the item and sale pages use the time and do not pass it on to the visitor', () => {
  for (const [page, field] of [['items/[id].tsx', 'opensAt'], ['sales/[id].tsx', 'nextItemOpensAt']]) {
    const source = readFileSync(join(__dirname, '../../pages', page), 'utf8');
    const propsPart = source.slice(source.indexOf('getStaticProps'));
    assert.match(propsPart, /cacheSecondsUntil\(/, page);
    assert.ok(propsPart.includes(field), page);
    for (const props of propsPart.match(/props:\s*\{[^}]*\}/g) ?? []) assert.ok(!props.includes(field), `${page}: ${props}`);
  }
});
