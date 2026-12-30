/**
 * When shoppers can see a sale: the guides and the help page say what the product does. They described a "Visibility Window" of
 * 7 or 14 days, hiding a sale from search and going back to Draft. None of that exists: a sale shows from the moment it is
 * published until its end date or Close Early.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getGuideBySlug, guides } from '../../data/guides';

const read = (name: string) => fs.readFileSync(path.join(__dirname, '../..', name), 'utf8');
const help = [...guides.map((g) => [g.slug, `${g.title}\n${g.relatedGuides.join(' ')}\n${g.body}`]), ...['support', 'guide', 'faq'].map((p) => [p, read(`pages/${p}.tsx`)])];

test('no guide or help page describes a setting for it', () => {
  for (const [name, text] of help) {
    assert.doesNotMatch(text, /visibility[ -]window/i, name);
    assert.doesNotMatch(text, /hide from search|hidden sale|number of days before the sale/i, name);
  }
  for (const slug of ['create-your-first-sale', 'schedule-and-visibility']) assert.doesNotMatch(getGuideBySlug(slug)!.body, /\*\*Unpublish\*\*/); // items have it, sales don't
});

test('the guide to it is linked by its own name', () => {
  const guide = getGuideBySlug('schedule-and-visibility')!;
  const linking = guides.filter((g) => g.relatedGuides.includes(guide.slug));
  assert.ok(linking.length >= 7, String(linking.length)); // four of them pointed at a guide that isn't there
  for (const g of linking) assert.ok(g.body.includes(`[${guide.title}](`), g.slug);
});

test('the buttons they name are there, and the server still has nothing between published and visible', () => {
  const create = read('pages/organizer/create-sale.tsx');
  for (const label of ['Publish now', 'Save as draft', 'Save draft &amp; exit']) assert.ok(create.includes(label), label);
  assert.match(create, /Scheduling coming soon/); // once this works, both guides and the help page can say so
  const edit = read('pages/organizer/edit-sale/[id].tsx');
  for (const label of ['Close Early', 'Reopen', 'Delete Sale']) assert.ok(edit.includes(label), label);
  assert.ok(read('pages/organizer/add-items/[saleId].tsx').includes('Buyer Preview'));
  const server = read('../backend/src/controllers/saleController.ts');
  assert.match(server, /DRAFT: \['PUBLISHED'\],\s+PUBLISHED: \['ENDED'\],\s+ENDED: \['PUBLISHED'\]/); // never back to Draft
});
