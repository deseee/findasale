/**
 * "Add to Calendar" when the server can't be reached: the page writes the file itself. It repeated the start and end of an
 * imported weekend as the hours of every day, which nobody stated.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { saleDayWindows } from '../saleDates';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/sales/s1' });
Object.assign(g, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true });
g.fetch = async () => { throw new Error('offline'); };
let file = '';
window.HTMLAnchorElement.prototype.click = function () { file = decodeURIComponent(this.getAttribute('href')); };

const loader = Module as any;
const load = loader._load;
loader._load = function (request: string, parent: any, isMain: boolean) {
  if (/ToastContext$/.test(request)) return { __esModule: true, useToast: () => ({ showToast: () => undefined }) };
  return load.call(this, request, parent, isMain);
};
const fromHere = createRequire(path.join(__dirname, 'x.js'));
const React = g.React = fromHere('react'); // the .tsx files get the classic JSX transform here
const { createRoot } = fromHere('react-dom/client');
const { act } = fromHere('react-dom/test-utils');
const AddToCalendarButton = fromHere('../../components/AddToCalendarButton.tsx').default;
loader._load = load;

// Saturday 9 AM to Sunday 3 PM
const [startDate, endDate] = ['2027-02-20T14:00:00.000Z', '2027-02-21T20:00:00.000Z'];
const saleDays = [{ startsAt: startDate, endsAt: '2027-02-20T20:00:00.000Z' }, { startsAt: '2027-02-21T14:00:00.000Z', endsAt: endDate }];
const [SAT, SUN] = [['20270220T140000Z', '20270220T200000Z', '1'], ['20270221T140000Z', '20270221T200000Z', '1']];

/** The start and end of every event in the file for this sale. */
async function events(over: { sourceName?: string; saleDaysSource?: string }) {
  const sale = { startDate, endDate, state: 'MI', saleTimeZone: 'America/Detroit', datesAreDayOnly: false, saleDays, saleDaysSource: 'derived', ...over };
  const box = window.document.body.appendChild(window.document.createElement('div'));
  const root = createRoot(box);
  const shown = { saleId: 's1', title: 'Weekend sale', startDate, endDate, address: '', city: 'Paw Paw', state: 'MI', datesAreDayOnly: false };
  await act(async () => root.render(React.createElement(AddToCalendarButton, { ...shown, days: saleDayWindows(sale) })));
  console.warn = () => undefined; // says that the server can't be reached
  await act(async () => { box.querySelector('a').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await act(async () => root.unmount());
  return file.split('BEGIN:VEVENT').slice(1).map((event) => ['DTSTART', 'DTEND', 'SEQUENCE'].map((name) => new RegExp(`${name}[:;]([^\\r]+)`).exec(event)?.[1]));
}

test('an import has one event from its start to its end, also with an answer from before the server left imports out', async () => {
  assert.deepEqual(await events({ sourceName: 'FacebookEvents' }), [['20270220T140000Z', '20270221T200000Z', '1']]);
});

test('hours that are known are one event per day', async () => {
  assert.deepEqual(await events({}), [SAT, SUN]);
  assert.deepEqual(await events({ sourceName: 'EstateSales.NET', saleDaysSource: 'explicit' }), [SAT, SUN]);
});

test('the sale page gives the button the days of its own list of hours', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../pages/sales/[id].tsx'), 'utf8');
  assert.match(page, /<AddToCalendarButton [^>]*days=\{saleDayWindows\(sale\)\}/);
});
