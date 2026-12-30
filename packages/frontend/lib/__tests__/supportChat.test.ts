/**
 * The support chat told a TEAMS organizer that chat is for PRO and TEAMS, because every 403 got that text. The page says what
 * the server says, and "0 requests left" isn't 20.
 * Run: npm test   (node:test through tsx)
 */
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/support' });
Object.assign(g, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

/** What the server answers to a question. */
let answer: () => object = () => ({});
let asked: unknown[] = [];
const refuse = (status: number, data: object) => { throw Object.assign(new Error(`HTTP ${status}`), { response: { status, data } }); };
const api = {
  get: async () => ({ data: { id: 'me', role: 'ORGANIZER', organizer: { subscriptionTier: 'TEAMS' } } }),
  post: async (url: string, body: unknown) => { asked.push([url, body]); return { data: answer() }; },
};
const replaced: [RegExp, object][] = [
  [/\/lib\/api\.ts$/, { default: api }],
  [/\.css$/, { default: new Proxy({}, { get: (_, name) => name }) }],
  [/\/next\/router\.js$/, { useRouter: () => ({ query: {} }) }],
  [/\/next\/head\.js$/, { default: () => null }],
];
const loader = Module as any;
const load = loader._load;
loader._load = function (request: string, parent: any, isMain: boolean) {
  let file = request;
  try { file = loader._resolveFilename(request, parent, isMain); } catch { /* load says so */ }
  const [, instead] = replaced.find(([name]) => name.test(file.replace(/\\/g, '/'))) ?? [];
  return instead ? { __esModule: true, ...instead } : load.call(this, request, parent, isMain);
};
const fromHere = createRequire(path.join(__dirname, 'x.js'));
const React = g.React = fromHere('react');
const { createRoot } = fromHere('react-dom/client');
const { act } = fromHere('react-dom/test-utils');
const Support = fromHere('../../pages/support.tsx').default;
loader._load = load;

let shut = async () => {};
async function ask(question: string) {
  const box = window.document.body.appendChild(window.document.createElement('div'));
  const root = createRoot(box);
  shut = async () => { await act(async () => root.unmount()); box.remove(); };
  await act(async () => root.render(React.createElement(Support)));
  const button = Array.from<any>(box.querySelectorAll('button')).find((b) => /Chat with Support/.test(b.textContent));
  await act(async () => button.click());
  const input = box.querySelector('input[aria-label="Type your question..."]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, question);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => { box.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  return box.querySelector('.chatWidget').textContent as string;
}
afterEach(async () => { await shut(); shut = async () => {}; asked = []; });
after(() => window.close());

test('a question gets its answer, and the last one of the day says 0 left', async () => {
  answer = () => ({ response: 'Open Edit Sale.', timestamp: '2026-12-30T12:00:00Z', remainingRequests: 0 });
  const text = await ask('How do I publish?');
  assert.deepEqual(asked, [['/support/chat', { message: 'How do I publish?' }]]);
  assert.match(text, /Open Edit Sale\./);
  assert.match(text, /\b0 requests left today/);
});

test('a refusal is told in the words of the server', async () => {
  answer = () => refuse(403, { message: 'CSRF token validation failed. Please refresh the page and try again.' });
  const text = await ask('Hello?');
  assert.match(text, /Please refresh the page and try again/);
  assert.doesNotMatch(text, /tiers only/);
});

test('a limit too, and nothing at all has a text of its own', async () => {
  answer = () => refuse(429, { message: 'Chat limit reached (20 per day). Please try again tomorrow.', remaining: 0 });
  const text = await ask('Hello?');
  assert.match(text, /Chat limit reached \(20 per day\)/);
  assert.match(text, /\b0 requests left today/);
  await shut();
  answer = () => { throw new Error('Network Error'); };
  assert.match(await ask('Hello?'), /Failed to send message\. Please try again\./);
});
