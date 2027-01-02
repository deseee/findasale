/**
 * Two pages for a member who spent XP. The Explorer's Guild guide showed what is left as "Current XP" above a bar of what was
 * earned, so the two numbers contradicted each other. And the share card themes went by what is left, so spending XP locked a
 * theme that was open.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/' });
Object.assign(g, { window, document: window.document, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true });
g.fetch = async () => ({ ok: true, blob: async () => new Blob(['x']) });
URL.createObjectURL = () => 'blob:card';
URL.revokeObjectURL = () => undefined;

let user: any;
let profile: any;
const sale = {
  id: 's1', title: 'Weekend sale', description: '', address: '12 Oak St', city: 'Paw Paw', state: 'MI', zip: '49079',
  startDate: '2099-05-01T13:00:00.000Z', endDate: '2099-05-01T19:00:00.000Z', organizer: { id: 'o1', userId: 'me', phone: '', email: '' },
};
const items: object[] = [];
const router = { query: { saleId: 's1' }, push: async () => true };
const replaced: [RegExp, object][] = [
  [/\/components\/AuthContext(\.tsx)?$/, { useAuth: () => ({ user, isLoading: false }) }],
  [/\/components\/ToastContext(\.tsx)?$/, { useToast: () => ({ showToast: () => undefined }) }],
  [/\/hooks\/useOrganizerTier(\.tsx?)?$/, { useOrganizerTier: () => ({ canAccess: () => true, tierKnown: true }) }],
  [/\/hooks\/useXpProfile(\.ts)?$/, { default: () => ({ data: profile, isLoading: !profile }) }],
  [/@tanstack\/react-query/, { useQuery: ({ queryKey }: any) => ({ data: queryKey[0] === 'sale' ? sale : items, isLoading: false }) }],
  [/\/next\/router(\.js)?$/, { useRouter: () => router }],
  [/\/next\/head(\.js)?$/, { default: () => null }],
  [/\/next\/link(\.js)?$/, { default: ({ children }: any) => children }],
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
const React = g.React = fromHere('react'); // the .tsx files get the classic JSX transform here
const { createRoot } = fromHere('react-dom/client');
const { act } = fromHere('react-dom/test-utils');
const GuildPrimerPage = fromHere('../../pages/shopper/guild-primer.tsx').default;
const PromotePage = fromHere('../../pages/organizer/promote/[saleId].tsx').default;
loader._load = load;

/** Signed in with this many XP to spend, out of what was earned. The profile is null until it is loaded. */
function member(balance: number, earned: number | null) {
  user = { id: 'me', roles: ['USER', 'ORGANIZER'], guildXp: balance };
  profile = earned === null ? undefined : {
    guildXp: balance, spendableXp: balance, explorerRank: 'RANGER', rankProgress: { currentXp: earned, nextRankXp: 5000, nextRank: 'SAGE' },
  };
}
async function open(page: any) {
  const box = window.document.createElement('div');
  const root = createRoot(box);
  await act(async () => root.render(React.createElement(page)));
  const text: string = box.textContent.replace(/\s+/g, ' ');
  const locked = Array.from<any>(box.querySelectorAll('button[disabled]')).map((b) => b.textContent);
  await act(async () => root.unmount());
  return { text, locked };
}

test('the guide says which number is left to spend and which was earned', async () => {
  member(120, 2120);
  const { text } = await open(GuildPrimerPage);
  assert.match(text, /XP to spend120/);
  assert.match(text, /Progress to Sage2,120 \/ 5,000 XP earned\. XP you spend still counts here\./);
  assert.doesNotMatch(text, /Current XP/);
});

test('a share card theme that was unlocked stays unlocked when the XP is spent', async () => {
  member(120, 2120);
  const { text, locked } = await open(PromotePage);
  assert.deepEqual(locked, ['🎨BrandedEarn 2,500 XP']);
  assert.match(text, /Themes unlock with the XP you've earned\. Spending XP doesn't lock them again\./);
});

test('themes nobody earned yet stay locked, and before the profile is here the balance opens what it can', async () => {
  member(499, 499);
  assert.equal((await open(PromotePage)).locked.length, 5);
  member(600, null);
  assert.deepEqual((await open(PromotePage)).locked, ['⚡BoldEarn 1,500 XP', '🎨BrandedEarn 2,500 XP', '🖼️PhotoEarn 1,000 XP']);
});
