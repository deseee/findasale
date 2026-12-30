/**
 * The photos of a sale survive a reload of create-sale, a second tab and a new title on edit-sale: a page sends photos only
 * when they were changed there, on top of what the sale has by then.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SaleCoverPhotoManager from '../../components/SaleCoverPhotoManager';
import { changeCover, mergePhotos, NO_PHOTOS, parseStoredPhotos, photosChanged, savePhotoChanges, seenPhotos } from '../salePhotos';

const read = (name: string) => fs.readFileSync(path.join(__dirname, '../..', name), 'utf8');

/** One sale on the server. */
function server(photoUrls: string[]) {
  const sale = { photoUrls };
  const puts: any[] = [];
  return {
    sale,
    puts,
    get: async () => ({ data: { ...sale } }),
    put: async (_url: string, body: any) => { puts.push(body); Object.assign(sale, body); return { data: { ...sale } }; },
  };
}

test('a restored draft gets the photos its sale has, and sends none of them back', async () => {
  const photos = seenPhotos(NO_PHOTOS, ['a', 'b']);
  assert.deepEqual(photos, { urls: ['a', 'b'], saved: ['a', 'b'] });
  assert.equal(photosChanged(photos), false);
  const api = server(['a', 'b']);
  assert.deepEqual(await savePhotoChanges(api, 's', photos, api.sale.photoUrls), ['a', 'b']);
  assert.deepEqual(api.puts, []);
});

test('photos that are not here yet are not wiped by saving', async () => {
  const api = server(['a', 'b']);
  assert.deepEqual(await savePhotoChanges(api, 's', NO_PHOTOS, ['a', 'b']), ['a', 'b']);
  assert.deepEqual(api.puts, []);
  // One added before they came: it goes behind them, the cover stays.
  await savePhotoChanges(api, 's', { urls: ['c'], saved: [] }, ['a', 'b']);
  assert.deepEqual(api.sale.photoUrls, ['a', 'b', 'c']);
});

test('a second tab keeps what the first one did', () => {
  const merge = (urls: string[], saved: string[], now: string[]) => mergePhotos({ urls, saved }, now).join('');
  assert.equal(merge(['a', 'c'], ['a'], ['a', 'b']), 'abc'); // each tab added one
  assert.equal(merge(['a', 'b'], ['a', 'b'], ['b']), 'b'); // removed there, untouched here
  assert.equal(merge(['a', 'b', 'c'], ['a', 'b'], ['b']), 'bc'); // removed there, another one added here
  assert.equal(merge(['b'], ['a', 'b'], ['a', 'b', 'd']), 'bd'); // removed here, added there
  assert.equal(merge([], ['a'], ['a']), ''); // the organizer may still remove them all
});

test('a new order and a new cover made here stay', () => {
  const merge = (urls: string[], saved: string[], now: string[]) => mergePhotos({ urls, saved }, now).join('');
  assert.equal(merge(['b', 'a'], ['a', 'b'], ['a', 'b']), 'ba');
  assert.equal(merge(['c', 'a'], ['a'], ['a', 'd']), 'cad');
});

test('a photo added while the sale is being saved is still a change afterwards', () => {
  const photos = seenPhotos({ urls: ['a', 'b', 'c'], saved: ['a'] }, ['a', 'b']);
  assert.deepEqual(photos, { urls: ['a', 'b', 'c'], saved: ['a', 'b'] });
  assert.equal(photosChanged(photos), true);
});

test('the copy in the browser is read back, whatever is in it', () => {
  assert.deepEqual(parseStoredPhotos(JSON.stringify({ urls: ['a'], saved: [] })), { urls: ['a'], saved: [] });
  for (const raw of [null, '', '{', 'null', '[]', '{"urls":5,"saved":[1]}']) assert.deepEqual(parseStoredPhotos(raw), NO_PHOTOS);
});

test('another cover on edit-sale leaves the other photos of the sale', async () => {
  const api = server(['a', 'b', 'c']);
  assert.deepEqual(await changeCover(api, 's', 'a', 'x'), ['x', 'b', 'c']); // was ['x']
  assert.deepEqual(await changeCover(api, 's', 'x', null), ['b', 'c']); // was []
  assert.deepEqual(api.sale.photoUrls, ['b', 'c']);
  assert.deepEqual(await changeCover(server([]), 's', undefined, 'x'), ['x']);
  // The cover this tab shows is gone already: nothing else is removed for it.
  const other = server(['n', 'b']);
  assert.deepEqual(await changeCover(other, 's', 'a', null), ['n', 'b']);
  assert.deepEqual(other.puts, []);
});

test('and it says that they stay', () => {
  const html = (photoUrls: string[]) =>
    renderToStaticMarkup(React.createElement(SaleCoverPhotoManager, { saleId: 's', photoUrls, onPhotosChange: () => {} }));
  assert.match(html(['a', 'b', 'c']), /src="a"/);
  assert.match(html(['a', 'b', 'c']), /The sale&#x27;s 2 other photos stay when you change it/);
  assert.match(html(['a', 'b']), /other photo stays when you change it/);
  assert.doesNotMatch(html(['a']), /other photo/);
  assert.match(html([]), /Click to upload a cover photo/);
});

test('both pages save through this, and never send the whole list along with the sale', () => {
  const create = read('pages/organizer/create-sale.tsx');
  assert.match(create, /const \{ status: _status, photoUrls: _photoUrls, \.\.\.updateBody \} = payload;\s+const \{ data, oldPinKept \} = await saveSale\(api, existing\.id, \{ \.\.\.updateBody, onlyIfDraft: true \}\);/);
  assert.match(create, /api\.get\(`\/sales\/\$\{serverSaleId\}`\)/);
  assert.match(create, /finishDraft\(form\.draftKey, sale,/); // takes the photos out of the browser too (saleDraft.test.ts)
  const edit = read('pages/organizer/edit-sale/[id].tsx');
  assert.match(edit, /photoUrls: _photoUrls, \.\.\.common \} = rest;/);
  assert.doesNotMatch(read('components/SaleCoverPhotoManager.tsx'), /photoUrls: \[/);
});
