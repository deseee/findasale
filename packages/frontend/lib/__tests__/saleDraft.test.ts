/**
 * The half-made sale of create-sale, in more than one tab: every form keeps its own draft and its own sale on the server.
 * With one entry for the whole browser, a tab with another sale saved over the sale of the first tab.
 * Run: npm test   (node:test through tsx)
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  draftSale, finishDraft, forgetDraft, forgetDraftSale, forgetOthersDrafts, isFinishedAs, keepDraftInTab, newDraftKey, readDraft, rememberDraftSale, saveDraft,
  saveDraftPhotos, saveDraftSale, type DraftSale,
} from '../saleDraft';

class Store {
  items = new Map<string, string>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, String(value)); }
  removeItem(key: string) { this.items.delete(key); }
}
const g = globalThis as any;
afterEach(() => { delete g.window; });

/** A browser with a server behind it. Every tab has its own sessionStorage; `on` puts a tab in front. */
function browser(localStorage: any = new Store()) {
  const sales = new Map<string, { title: string; saves: number; status?: string }>();
  const gone = { response: { status: 404 } };
  return {
    sales,
    localStorage,
    tab(sessionStorage: any = new Store()) {
      const on = () => { g.window = { localStorage, sessionStorage }; };
      let form: any;
      let mine: any = null;
      const tab = {
        sessionStorage,
        /** Opens create-sale, or loads it again. */
        open(user = 'me') {
          on();
          forgetOthersDrafts(user);
          const draft = readDraft();
          if (draft) keepDraftInTab(draft);
          form = draft?.form ?? { draftKey: newDraftKey() };
          mine = draft ? draftSale(form.draftKey) : null;
          return form;
        },
        form: () => form,
        photos: () => { on(); return readDraft()?.photos ?? null; },
        type(title: string) { form = { ...form, title }; return tab; },
        next(user = 'me') { on(); return saveDraft({ form, photos: '{"urls":["a"],"saved":[]}', savedAt: 5, owner: user }); },
        /** With `done` the form is finished: its sale goes live. */
        async save(done = true) {
          on();
          const { title } = form;
          mine = await saveDraftSale({
            key: form.draftKey, content: title, mine,
            isGone: (error) => error === gone,
            statusOf: async (id) => {
              const at = sales.get(id);
              if (!at) throw gone;
              return at.status ?? 'DRAFT';
            },
            update: async (sale) => {
              const at = sales.get(sale.id)!;
              Object.assign(at, { title, saves: at.saves + 1 });
              const saved = { ...sale, savedAs: title };
              rememberDraftSale(form.draftKey, saved, 'me');
              return saved;
            },
            again: (sale) => sale,
            create: async () => {
              await null;
              const sale: DraftSale = { id: `s${sales.size + 1}`, savedAs: title };
              sales.set(sale.id, { title, saves: 1 });
              rememberDraftSale(form.draftKey, sale, 'me');
              return sale;
            },
          });
          on();
          const { id } = mine;
          if (done) {
            sales.get(id)!.status = 'PUBLISHED';
            finishDraft(form.draftKey, mine, 'me');
            mine = null;
          }
          return id;
        },
      };
      return tab;
    },
    titles: () => Array.from(sales.values()).map((sale) => sale.title),
  };
}

test('a second tab with another sale makes its own', async () => {
  const b = browser();
  const [older, newer] = [b.tab(), b.tab()];
  older.open();
  newer.open(); // both before anything was typed
  newer.type('Estate').next();
  await newer.save(false); // on the server, but publishing it failed
  older.type('Yard').next();
  await older.save(false); // was saved over Estate
  assert.deepEqual(b.titles(), ['Estate', 'Yard']);
  newer.type('Estate, day 2');
  await newer.save();
  await older.type('Yard, day 2').save();
  assert.deepEqual(b.titles(), ['Estate, day 2', 'Yard, day 2']);
});

test('after a reload each tab has its own draft, photos and sale back', async () => {
  const b = browser();
  const [one, two] = [b.tab(), b.tab()];
  one.open();
  two.open();
  one.type('Estate').next();
  await one.save(false);
  two.type('Yard').next(); // the last one saved in this browser
  assert.equal(one.open().title, 'Estate');
  assert.equal(two.open().title, 'Yard');
  await one.type('Estate 2').save(false);
  await two.save(false);
  assert.deepEqual(b.titles(), ['Estate 2', 'Yard']);
  // Closed and opened again later: the last one, with its own sale.
  const later = b.tab();
  assert.equal(later.open().title, 'Yard');
  await later.type('Yard 2').save();
  assert.deepEqual(b.titles(), ['Estate 2', 'Yard 2']);
});

test('the same form in two tabs is one sale, whoever saves first and also when the first is done', async () => {
  const b = browser();
  const one = b.tab();
  one.open();
  one.type('Estate').next();
  const two = b.tab();
  assert.equal(two.open().draftKey, one.form().draftKey);
  await two.save(false);
  await one.type('Estate sale').save(); // it had never heard of the sale the other tab made
  await two.type('Estate sale').save();
  assert.deepEqual(Array.from(b.sales.values()), [{ title: 'Estate sale', saves: 2, status: 'PUBLISHED' }]); // nothing left to write
  // And a copy of the tab: browsers copy its storage along.
  one.open();
  one.type('Moving').next();
  const copied = new Store();
  copied.items = new Map(one.sessionStorage.items);
  const copy = b.tab(copied);
  copy.open();
  assert.equal(await one.save(), await copy.save());
  assert.equal(b.sales.size, 2);
});

test('a form that is done is never saved over by a tab that made another sale of it', async () => {
  const b = browser();
  const one = b.tab();
  one.open();
  one.type('Saturday').next();
  const two = b.tab();
  two.open();
  await one.save();
  two.type('Sunday').next();
  two.open(); // and a reload in between
  await two.save();
  assert.deepEqual(b.titles(), ['Saturday', 'Sunday']);
});

test('a form that is done stays away from its sale, also while that is a draft with items', async () => {
  const b = browser();
  const [one, two, three] = [b.tab(), b.tab(), b.tab()];
  one.open();
  one.type('Saturday').next();
  const first = await one.save(false);
  two.open();
  three.open(); // both know the same draft
  await one.save();
  b.sales.get(first)!.status = 'DRAFT'; // it went on in add-items instead of live
  const key = two.form().draftKey;
  assert.equal(isFinishedAs(key, () => 'Saturday'), true);
  assert.equal(isFinishedAs(key, () => 'Sunday'), false);
  assert.equal(isFinishedAs(key, () => { throw new Error('half a form'); }), false);
  assert.equal(draftSale(key), null);
  await two.type('Sunday').save();
  await three.type('Monday').save(); // the form has another sale by now, and the first one is still not touched
  assert.deepEqual(b.titles(), ['Saturday', 'Sunday', 'Monday']);
  assert.equal(await two.type('Monday').save(), 's3');
  assert.equal(b.sales.size, 3);
});

test('two tabs that save the same form at the same moment make one sale', async () => {
  // One lock for the whole browser, like navigator.locks.
  const waiting = new Map<string, Promise<unknown>>();
  const request = (name: string, run: () => Promise<unknown>) => {
    const turn = (waiting.get(name) ?? Promise.resolve()).then(run, run);
    waiting.set(name, turn.catch(() => undefined));
    return turn;
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { locks: { request } }, configurable: true });
  try {
    const b = browser();
    const one = b.tab();
    one.open();
    one.type('Estate').next();
    const two = b.tab();
    two.open();
    await Promise.all([one.save(false), two.save(false)]);
    assert.deepEqual(Array.from(b.sales.values()), [{ title: 'Estate', saves: 2 }]);
  } finally {
    if (before) Object.defineProperty(globalThis, 'navigator', before);
    else delete g.navigator;
  }
});

test('a sale that was deleted meanwhile is made again from what is in the form, once', async () => {
  const b = browser();
  const one = b.tab();
  one.open();
  one.type('Estate').next();
  const first = await one.save(false);
  const two = b.tab();
  two.open(); // knows the same sale
  b.sales.clear();
  b.sales.set('other', { title: 'Other', saves: 1 });
  const second = await one.save(false);
  assert.notEqual(second, first);
  await two.save(false);
  assert.deepEqual(Array.from(b.sales.keys()), ['other', second]);
  // Any other refusal is passed on, and nothing new is made.
  await assert.rejects(saveDraftSale({
    key: one.form().draftKey, content: 'Estate', mine: null, isGone: () => false, statusOf: async () => 'DRAFT', again: () => assert.fail('it was not done'),
    update: async () => { throw new Error('storefront needs TEAMS'); }, create: async () => assert.fail('made a second one'),
  }), /TEAMS/);
  assert.equal(draftSale(one.form().draftKey)?.id, second);
  forgetDraftSale(one.form().draftKey, String(first)); // hears late that the first one is gone
  assert.equal(draftSale(one.form().draftKey)?.id, second);
});

test('finishing or starting fresh clears this form with its photos, and leaves the draft of another tab', async () => {
  const b = browser();
  const [one, two] = [b.tab(), b.tab()];
  one.open();
  two.open();
  one.type('Estate').next();
  two.type('Yard').next();
  assert.match(two.photos()!, /"a"/);
  saveDraftPhotos(two.form().draftKey, { urls: ['b'], saved: ['b'] });
  assert.match(two.photos()!, /"b"/);
  await one.save();
  assert.equal(b.tab().open().title, 'Yard');
  await two.save();
  assert.equal(two.photos(), null);
  assert.equal(b.tab().open().title, undefined);
  one.type('Third').next();
  forgetDraft(one.form().draftKey); // "Start fresh"
  assert.equal(one.open().title, undefined);
});

test('a draft from before the keys comes back with its sale, under one key in every tab', async () => {
  const b = browser();
  const old = { '': '{"title":"Estate"}', _saved_at: '1700000000000', _photos: '{"urls":["a"],"saved":[]}', _owner: 'me', _server_sale: '{"id":"s9"}' };
  for (const [key, value] of Object.entries(old)) b.localStorage.setItem(`findasale_create_sale_draft${key}`, value);
  b.sales.set('s9', { title: 'Estate', saves: 1 });
  const [one, two] = [b.tab(), b.tab()];
  assert.equal(one.open().title, 'Estate');
  assert.equal(two.open().draftKey, one.form().draftKey);
  one.next();
  assert.equal(one.open().draftKey, two.form().draftKey);
  assert.deepEqual([await one.save(), await two.save()], ['s9', 's9']);
  assert.equal(b.sales.size, 1);
});

test('the draft of another account is not shown, and one of this account is still found behind it', () => {
  const b = browser();
  const one = b.tab();
  one.open('someone');
  one.type('Theirs').next('someone');
  rememberDraftSale(one.form().draftKey, { id: 's1' }, 'someone');
  const key = one.form().draftKey;
  assert.equal(b.tab().open('me').title, undefined);
  assert.equal(draftSale(key), null);
  one.type('Theirs').next('someone');
  const two = b.tab();
  two.open('me');
  two.type('Mine').next('me');
  assert.equal(one.open('me').title, 'Mine'); // the tab still had theirs
});

test('blocked or full storage only means that nothing is kept', async () => {
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); }, removeItem() { throw new Error('blocked'); } };
  const b = browser(blocked);
  const one = b.tab(blocked);
  one.open();
  assert.equal(one.type('Estate').next(), false);
  const id = await one.save(false);
  assert.equal(await one.type('Estate 2').save(false), id); // the page itself still knows its sale
  assert.deepEqual(b.titles(), ['Estate 2']);
  delete g.window; // on the server that renders the page
  assert.equal(readDraft(), null);
});

test('create-sale keeps its draft through this and nowhere else', () => {
  const create = fs.readFileSync(path.join(__dirname, '../../pages/organizer/create-sale.tsx'), 'utf8');
  assert.doesNotMatch(create, /localStorage\.|sessionStorage\./);
  assert.match(create, /saveDraftSale\(\{\s+key: form\.draftKey,\s+content,\s+mine: serverSale,/);
  assert.match(create, /return refused\?\.status === 404 \|\|/);
  assert.equal(create.match(/wizardIsDone\(/g)!.length, 3); // published, waiting for the email, saved as a draft
  assert.doesNotMatch(create, /setForm\(DEFAULT_FORM\)/); // two forms would share a key
});
