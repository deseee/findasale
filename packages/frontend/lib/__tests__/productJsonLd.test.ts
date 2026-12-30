/**
 * productJsonLd: the per-item Product block on sale pages.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSaleProductsJsonLd } from '../seo/productJsonLd';
import { jsonLdSafe } from '../jsonLdSafe';

const parse = (data: unknown) => JSON.parse(jsonLdSafe(data));

test('the block is one object with an @graph, and only the wrapper has a @context', () => {
  const out = parse(buildSaleProductsJsonLd([{ title: 'Lamp' }, { title: 'Chair' }], 'Smith Estates'));
  assert.equal(Array.isArray(out), false);
  assert.equal(out['@context'], 'https://schema.org');
  assert.equal(out['@graph'].length, 2);
  for (const node of out['@graph']) {
    assert.equal(node['@type'], 'Product');
    assert.equal('@context' in node, false);
  }
});

test('a full item maps every field', () => {
  const [node] = parse(buildSaleProductsJsonLd([
    { title: 'Lamp', description: 'Brass', photoUrls: ['https://x/1.jpg', 'https://x/2.jpg'], category: 'Lighting', condition: 'like_new', price: 12.5 },
  ], 'Smith Estates'))['@graph'];
  assert.deepEqual(node, {
    '@type': 'Product',
    name: 'Lamp',
    description: 'Brass',
    image: 'https://x/1.jpg',
    category: 'Lighting',
    itemCondition: 'https://schema.org/RefurbishedCondition',
    offers: {
      '@type': 'Offer',
      priceCurrency: 'USD',
      price: '12.50',
      availability: 'https://schema.org/InStock',
      seller: { '@type': 'Organization', name: 'Smith Estates' },
    },
  });
});

test('missing fields are left out, a zero price is kept, an unknown condition reads as used', () => {
  const [bare, free, odd] = parse(buildSaleProductsJsonLd([
    { title: 'Bare', photoUrls: [] },
    { title: 'Free', price: 0 },
    { title: 'Odd', condition: 'WELL_LOVED' },
  ], 'S'))['@graph'];
  assert.deepEqual(Object.keys(bare), ['@type', 'name', 'offers']);
  assert.equal('price' in bare.offers, false);
  assert.equal(free.offers.price, '0.00');
  assert.equal(odd.itemCondition, 'https://schema.org/UsedCondition');
});
