/**
 * Every guide as a reader gets it, through the real page. It drew headings, lists and bold only, so links, tables, rules and the
 * script for the narrator of the video were on the page as they stand in the file.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import GuideBody from '../../components/GuideBody';
import { getGuideBySlug, guides, type GuideEntry } from '../../data/guides';
import { textForReaders } from '../guideText';

(globalThis as any).React = React; // the .tsx files get the classic JSX transform here
const page = require('../../pages/guides/[slug].tsx');
const organizerGuide = require('../../pages/guide.tsx').default; // /guide, with sections of its own

const pages = path.join(__dirname, '../../pages');
const read = async (guide: GuideEntry) => {
  const { props } = await page.getStaticProps({ params: { slug: guide.slug } });
  return { props, html: renderToStaticMarkup(React.createElement(page.default, props)) };
};
const draw = (body: string) => renderToStaticMarkup(React.createElement(GuideBody, { body, title: 'T' }));
const hrefs = (html: string) => Array.from(html.matchAll(/href="([^"]*)"/g), ([, href]) => href);

test('no guide shows a reader its markup or the script of its video', async () => {
  assert.ok(guides.length > 60, String(guides.length));
  for (const guide of guides) {
    const { props, html } = await read(guide);
    const text = html.replace(/<[^>]+>/g, '\n');
    for (const raw of [/\]\(/, /\|\s?---/, /^\s*\|/m, /^\s*---/m, /^\s*#+ /m, /^\s*(- |&gt; )/m, /\*\*[^*]+\*\*/, /(^|\s)\*\S[^*]*\*/, /`/, /\.md\b/]) {
      assert.doesNotMatch(text, raw, guide.slug);
    }
    // Nor in the data that goes along with the page.
    for (const script of [/(video|VO) script/i, /screen-capture (VO|voiceover)/i, /\bVO:/, /\[\d:\d\d/]) assert.doesNotMatch(html + JSON.stringify(props), script, guide.slug);
  }
});

test('every link in a guide leads to a page that is there', async () => {
  let links = 0;
  const sections = renderToStaticMarkup(React.createElement(organizerGuide));
  for (const guide of guides) {
    const { html, props } = await read(guide);
    for (const href of hrefs(html).filter((h) => !h.startsWith('https://finda.sale/'))) {
      links++;
      assert.match(href, /^(\/|https:\/\/)/, `${guide.slug}: ${href}`);
      const [, slug] = /^\/guides\/(.+)$/.exec(href) ?? [];
      if (slug) assert.ok(getGuideBySlug(slug), `${guide.slug}: ${href}`);
      else if (href.startsWith('/')) {
        const [name, section] = href.slice(1).split('#');
        const file = ['.tsx', '/index.tsx'].map((end) => path.join(pages, name + end)).find((f) => fs.existsSync(f));
        assert.ok(file, `${guide.slug}: ${href}`);
        if (section) assert.ok(name === 'guide' && sections.includes(` id="${section}"`), `${guide.slug}: ${href}`);
      }
    }
    // As many as were written, so none of them is only text now.
    const written = Array.from(textForReaders(guide.body, () => false).matchAll(/\]\([^)]+\)/g)).length;
    assert.equal(hrefs(renderToStaticMarkup(React.createElement(GuideBody, { body: props.guide.body, title: guide.title }))).length, written, guide.slug);
    for (const slug of guide.relatedGuides) assert.ok(getGuideBySlug(slug) && slug !== guide.slug, `${guide.slug}: ${slug}`);
    assert.equal(new Set(guide.relatedGuides).size, guide.relatedGuides.length, guide.slug);
  }
  assert.ok(links > 400, String(links));
});

test('the scripts stay in the data, and only they are left out', () => {
  const withScript = guides.filter((g) => /^## .*(video|VO) script/im.test(g.body));
  assert.equal(withScript.length, 16);
  const words = (text: string) => text.split('\n').filter((line) => line.trim() && line !== '---');
  for (const guide of guides) {
    const shown = textForReaders(guide.body, () => false);
    const headings = guide.body.split('\n').filter((line) => /^#/.test(line) && !/(video|VO) script/i.test(line));
    assert.deepEqual(shown.split('\n').filter((line) => /^#/.test(line)), headings, guide.slug);
    if (!withScript.includes(guide)) assert.deepEqual(words(shown), words(guide.body), guide.slug);
  }
  assert.match(textForReaders(getGuideBySlug('holds-for-shoppers')!.body, () => false), /\*Last updated: 2026-05-16\*$/);
});

test('no guide stops in the middle of a sentence, a question or its video', () => {
  const cut: string[] = [];
  for (const { slug, body } of guides) {
    const lines = body.split('\n').map((line) => line.trim()).filter((line) => line && line !== '---');
    const odd = (text: string, mark: string) => text.split(mark).length % 2 === 0;
    lines.forEach((line, i) => {
      const last = i === lines.length - 1;
      const isText = !/^(#|- |\d+\. |\|)/.test(line);
      const problems = [
        (last || isText) && !/[.!?:"”)\]*`|\d]$/.test(line) && 'no end',
        (odd(line, '**') || odd(line, '`') || line.split('(').length !== line.split(')').length) && 'left open',
        /^\*\*Q\b/.test(line) && (last || /^(\*\*Q|#)/.test(lines[i + 1])) && 'no answer',
      ].filter(Boolean);
      if (problems.length) cut.push(`${slug}: ${problems.join(', ')}: ${line.slice(-60)}`);
    });
    if (odd(body, '"')) cut.push(`${slug}: a quote that isn't closed`);
    // "30-second vertical" with [0:23–0:30] as its last shot.
    const [, seconds] = /\b(\d+)-second\b[^]*\[\d:\d\d/.exec(body) ?? [];
    const [, m, s] = Array.from(body.matchAll(/\[\d:\d\d–(\d):(\d\d)[\]\s]/g)).pop() ?? [];
    // One was timed 5 seconds shorter than it says, with its last words in it.
    if (seconds && m && Number(seconds) - (Number(m) * 60 + Number(s)) > 5) cut.push(`${slug}: the video stops at ${m}:${s} of ${seconds} seconds`);
  }
  assert.deepEqual(cut, []);
});

test('links, tables and lists', () => {
  assert.match(draw('See [our **page**](/plan) now'), /See <a [^>]*href="\/plan"[^>]*>our <strong>page<\/strong><\/a> now/);
  assert.match(draw('[Square](https://squareup.com/x)'), /<a href="https:\/\/squareup\.com\/x" target="_blank" rel="noopener noreferrer"/);
  for (const nowhere of ['javascript:alert(1', '//evil.example', '/\\evil.example', '#', 'gone.md']) assert.match(draw(`Go [there](${nowhere})`), />Go there<\/p>/, nowhere);
  const table = draw('Costs:\n\n| Plan | **Fee** |\n| :--- | ---: |\n| Simple | 8% |\n| Pro | |\n\nAfter');
  assert.match(table, /<thead><tr[^>]*><th[^>]*>Plan<\/th><th[^>]*><strong>Fee<\/strong><\/th><\/tr><\/thead>/);
  assert.equal(table.match(/<tr/g)!.length, 3);
  assert.equal(table.match(/<td/g)!.length, 4);
  assert.match(table, /After<\/p>/);
  assert.match(draw('1. One\n    - a\n    - b\n2. Two\n\nText\n\n3. Three'), /<ol start="1"[^>]*><li>One<ul[^>]*><li>a<\/li><li>b<\/li><\/ul><\/li><li>Two<\/li><\/ol>.*<ol start="3"/);
  assert.match(draw('A `/organizer/pos` and *so on*, 2 * 3 * 4'), /<code[^>]*>\/organizer\/pos<\/code> and <em>so on<\/em>, 2 \* 3 \* 4/);
  assert.equal(draw('# t\n\nText').includes('<h2'), false); // the page has the title already
});
