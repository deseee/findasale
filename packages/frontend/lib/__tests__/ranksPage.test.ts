/**
 * /shopper/ranks for a member who spent XP: the rank held and the ones below it are open, and "XP to go" counts what was
 * earned. Both went by the balance, so the member's own rank was shown as locked.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/shopper/ranks' });
Object.assign(g, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true });

let profile: any;
const replaced: [RegExp, object][] = [
  [/\/components\/AuthContext(\.tsx)?$/, { useAuth: () => ({ user: { id: 'me' }, isLoading: false }) }],
  [/\/hooks\/useXpProfile(\.ts)?$/, { default: () => ({ data: profile, isLoading: false }) }],
  [/\/next\/router(\.js)?$/, { useRouter: () => ({ query: {}, push: async () => true }) }],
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
const RanksPage = fromHere('../../pages/shopper/ranks.tsx').default;
loader._load = load;

const NEXT: Record<string, [string | null, number | null]> = { INITIATE: ['SCOUT', 500], RANGER: ['SAGE', 5000], GRANDMASTER: [null, null] };

/** The page as this member sees it: the balance on top, and what each rank card says at its foot. */
async function open(explorerRank: string, guildXp: number, earned: number) {
  const [nextRank, nextRankXp] = NEXT[explorerRank];
  profile = { guildXp, spendableXp: guildXp, explorerRank, rankProgress: { currentXp: earned, nextRankXp, nextRank } };
  const box = window.document.createElement('div');
  const root = createRoot(box);
  await act(async () => root.render(React.createElement(RanksPage)));
  const cards: Record<string, string> = {};
  for (const title of Array.from<any>(box.querySelectorAll('h2'))) {
    const card = title.closest('.border-l-4');
    const text = card.textContent.replace(/\s+/g, ' ');
    const says = [/Your rank/, /You've unlocked this rank/, /Unlock at [\d,]+ XP ?[\d,]+ XP to go/].flatMap((what) => what.exec(text) ?? []);
    cards[title.textContent] = [...says, ...(/opacity-60/.test(card.className) || /text-gray-500/.test(title.className) ? ['grey'] : [])].join('; ');
  }
  const top = box.textContent.replace(/\s+/g, ' ');
  await act(async () => root.unmount());
  return { cards, top };
}

test('a Ranger who spent nearly everything still has Ranger and what is below it', async () => {
  const { cards, top } = await open('RANGER', 120, 2120);
  assert.deepEqual(cards, {
    Initiate: "You've unlocked this rank",
    Scout: "You've unlocked this rank",
    Ranger: 'Your rank',
    Sage: 'Unlock at 5,000 XP2,880 XP to go; grey',
    Grandmaster: 'Unlock at 12,000 XP9,880 XP to go; grey',
  });
  assert.match(top, /Your Guild XP balance120 XPCurrent Rank: Ranger/);
  assert.match(top, /Next: Sage2,880 XP remaining/); // the same number as on the card
});

test('a Grandmaster who spent it has every rank', async () => {
  const { cards } = await open('GRANDMASTER', 40, 12500);
  assert.equal(cards.Grandmaster, 'Your rank');
  for (const below of ['Initiate', 'Scout', 'Ranger', 'Sage']) assert.equal(cards[below], "You've unlocked this rank");
});

test('a new member sees every rank to come', async () => {
  const { cards } = await open('INITIATE', 100, 100);
  assert.equal(cards.Initiate, 'Your rank');
  assert.equal(cards.Scout, 'Unlock at 500 XP400 XP to go; grey');
  assert.equal(cards.Grandmaster, 'Unlock at 12,000 XP11,900 XP to go; grey');
});
