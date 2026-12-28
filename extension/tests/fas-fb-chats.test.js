'use strict';
// Facebook deals agreed in a chat (extension 1.0.116): run with `node extension/tests/fas-fb-chats.test.js`.
// The structure is what Facebook's chat windows showed on 2026-12-28. Titles, names and messages are made up.
const assert = require('assert');
const C = require('../fas-fb-chats.js');
const NOW = new Date(2026, 11, 28, 14, 0);   // a Monday

// days as Facebook writes them
assert.strictEqual(C.dayOf('August 24, 2026, 9:42 AM', NOW), '2026-08-24');
assert.strictEqual(C.dayOf('August 24, 9:42 AM', NOW), '2026-08-24');
assert.strictEqual(C.dayOf('Saturday 9:42 AM', NOW), '2026-12-26'); assert.strictEqual(C.dayOf('Monday 9:42 AM', NOW), '2026-12-21');
assert.strictEqual(C.dayOf('Yesterday at 9:42 AM', NOW), '2026-12-27'); assert.strictEqual(C.dayOf('9:42 AM', NOW), '2026-12-28');
assert.strictEqual(C.dayOf('just now-ish', NOW), '');
assert.deepStrictEqual(C.amounts('I have the 9 dollars, or $1,250.50? model 2045, $12.505'), [9, 1250.5]);

function chat(o) {
  const rows = o.messages.map(([when, text]) => ({ getAttribute: () => 'Enter, Message sent ' + when + ' by Sam Example: ' + text }));
  const logText = [o.start ? 'Sam started this chat. ' : '', o.messages.map((m) => m[1]).join(' '), o.note || ''].join('');
  const box = { parentElement: null, textContent: 'Sam ' + (o.head || 'SOLD - ' + o.title) + ' ' + (o.button || 'See details') + logText,
    querySelectorAll: () => [{ textContent: o.button || 'See details' }] };
  const inner = { parentElement: box, textContent: logText, querySelectorAll: () => [] };
  return { parentElement: inner, textContent: logText, getAttribute: () => 'Messages in conversation titled Sam Example \u00b7 ' + o.title, querySelectorAll: () => rows };
}
const read = (o) => C.readChats({ querySelectorAll: () => [chat(o)] }, NOW)[0];
const deal = { title: 'Game Cartridge \u00b7 NES', button: 'Rate buyer', start: true, messages: [['August 26, 2026, 5:00 PM', 'Is this available?'], ['August 27, 2026, 9:42 AM', 'I have the 9 dollars']] };

const got = read(deal);
assert.deepStrictEqual(got, { chatId: got.chatId, title: 'Game Cartridge \u00b7 NES', lastDay: '2026-08-27', price: 9 });
assert.ok(/^h[a-z0-9]{7}$/.test(got.chatId)); assert.ok(!/sam|dollars|available/i.test(JSON.stringify(got)), 'no name and no message leaves the page');

// only the buyer: everyone else in the same listing's chats sees no rating
assert.strictEqual(read(Object.assign({}, deal, { button: 'See details' })), undefined);
assert.ok(read(Object.assign({}, deal, { button: 'See details', note: ' Your rating was submitted' })));
assert.strictEqual(read(Object.assign({}, deal, { head: '$9 - Game Cartridge' })), undefined, 'not sold');
assert.strictEqual(read(Object.assign({}, deal, { messages: [] })), undefined, 'messages not loaded yet');

// a price only when it can be nothing else
const price = (o) => read(Object.assign({}, deal, o)).price;
assert.strictEqual(price({ start: false }), undefined, 'the start of the chat is not loaded');
assert.strictEqual(price({ messages: deal.messages.concat([['August 27, 2026, 10:00 AM', 'make it $8']]) }), undefined, 'two amounts');
assert.strictEqual(price({ messages: deal.messages.concat([['August 27, 2026, 10:00 AM', 'can you ship it']]) }), undefined, 'shipping may be in it');
// stickers and pictures sent later are not the deal
assert.strictEqual(read(Object.assign({}, deal, { messages: deal.messages.concat([['September 9, 2026, 1:00 PM', '\ud83d\udc4d'], ['September 9, 2026, 1:00 PM', 'One rich content']]) })).lastDay, '2026-08-27');
console.log('fas-fb-chats: all assertions passed');
