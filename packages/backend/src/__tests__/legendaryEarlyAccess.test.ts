/**
 * Who may see a Legendary item, and when (lib/saleLocationPrivacy.isItemEmbargoedForViewer): publish + 12h for
 * anonymous shoppers, earlier by the rank head start, immediately with Hunt Pass
 * (which Grandmaster rank includes).
 */
import { canViewerBuyItemOnline } from '../helpers/purchasableItem';
import { isItemEmbargoedForViewer, nextPublicReleaseAt, notEmbargoedForViewerWhere, publicHoldEndsAt } from '../lib/saleLocationPrivacy';
import { getRankBenefits } from '../utils/rankUtils';
import { matchesWhere } from './helpers/prismaWhereMatcher';

const HOUR = 3600000;
const PUBLISHED_AT = new Date('2026-12-29T00:00:00Z');
const after = (hours: number) => new Date(PUBLISHED_AT.getTime() + hours * HOUR);
const REVEAL = after(12);

const switched = { createdAt: new Date('2026-12-01T00:00:00Z'), rarity: 'COMMON', isLegendary: true, legendaryVisibleAt: REVEAL, earlyAccessUntil: null };
const rarityLegendary = { ...switched, isLegendary: false, rarity: 'LEGENDARY', earlyAccessUntil: REVEAL };

const viewer = (explorerRank: string, extra: Record<string, unknown> = {}) => ({ id: 'u', explorerRank, ...extra });

describe.each([
  ['switch-marked', switched],
  ['LEGENDARY rarity', rarityLegendary],
])('%s item', (_label, item) => {
  it.each([
    ['anonymous', null, 12],
    ['Initiate', viewer('INITIATE'), 12],
    ['Scout', viewer('SCOUT'), 11],
    ['Ranger', viewer('RANGER'), 10],
    ['Sage', viewer('SAGE'), 8],
  ])('%s sees it %s hours after publish, not a minute sooner', (_name, who, opensAt) => {
    expect(isItemEmbargoedForViewer(item, who, new Date(after(opensAt as number).getTime() - 60000))).toBe(true);
    expect(isItemEmbargoedForViewer(item, who, after(opensAt as number))).toBe(false);
  });

  it('a Grandmaster has Hunt Pass included and sees it at once', () => {
    expect(isItemEmbargoedForViewer(item, viewer('GRANDMASTER'), PUBLISHED_AT)).toBe(false);
  });

  it('Hunt Pass holders see it at once; an expired pass does not count', () => {
    const active = viewer('INITIATE', { huntPassActive: true, huntPassExpiry: after(500) });
    const expired = viewer('INITIATE', { huntPassActive: true, huntPassExpiry: after(-1) });
    expect(isItemEmbargoedForViewer(item, active, PUBLISHED_AT)).toBe(false);
    expect(isItemEmbargoedForViewer(item, expired, PUBLISHED_AT)).toBe(true);
  });
});

it('rank head starts match the rank pages', () => {
  expect(['INITIATE', 'SCOUT', 'RANGER', 'SAGE', 'GRANDMASTER'].map((r) => getRankBenefits(r).legendaryEarlyAccessHours)).toEqual([0, 1, 2, 4, 6]);
});

it('rank gives no head start on RARE items', () => {
  const rare = { createdAt: PUBLISHED_AT, rarity: 'RARE', isLegendary: false };
  expect(isItemEmbargoedForViewer(rare, viewer('SAGE'), after(5))).toBe(true);
  expect(isItemEmbargoedForViewer(rare, null, after(6))).toBe(false);
});

it('an old draft published today is held from publish, not from creation', () => {
  expect(isItemEmbargoedForViewer(switched, null, after(1))).toBe(true);
});

it('a stamp in the past (already public) is not held again by a fresh creation date', () => {
  const item = { createdAt: PUBLISHED_AT, rarity: 'LEGENDARY', isLegendary: false, legendaryVisibleAt: PUBLISHED_AT };
  expect(isItemEmbargoedForViewer(item, null, after(1))).toBe(false);
});

describe('the list query and the page follow one rule', () => {
  const rare = { createdAt: PUBLISHED_AT, rarity: 'RARE', isLegendary: false, legendaryVisibleAt: null, earlyAccessUntil: null };
  const items: Array<[string, Record<string, unknown>]> = [
    ['switch-marked', switched],
    ['LEGENDARY rarity', rarityLegendary],
    ['LEGENDARY never stamped', { ...rare, rarity: 'LEGENDARY' }],
    ['LEGENDARY already public', { ...rarityLegendary, legendaryVisibleAt: PUBLISHED_AT, earlyAccessUntil: null }],
    ['RARE', rare],
    ['RARE marked Legendary', { ...switched, createdAt: PUBLISHED_AT, rarity: 'RARE' }],
    ['plain with a hold', { ...rare, rarity: 'COMMON', earlyAccessUntil: after(5) }],
    ['plain', { ...rare, rarity: 'COMMON' }],
  ];
  const viewers = [
    null,
    ...['INITIATE', 'SCOUT', 'RANGER', 'SAGE', 'GRANDMASTER'].map((rank) => viewer(rank)),
    viewer('INITIATE', { huntPassActive: true, huntPassExpiry: after(500) }),
    viewer('GRANDMASTER', { fraudSuspect: true }),
  ];

  it.each(items)('%s', (_label, item) => {
    for (const who of viewers) {
      for (let hour = 0; hour <= 13; hour += 0.5) {
        const now = after(hour);
        expect([who?.explorerRank, hour, matchesWhere(item, notEmbargoedForViewerWhere(who, now))]).toEqual([
          who?.explorerRank, hour, !isItemEmbargoedForViewer(item, who, now),
        ]);
      }
    }
  });

  it.each(items)('%s: publicHoldEndsAt is the minute it opens for everyone', (_label, item) => {
    const endsAt = publicHoldEndsAt(item);
    expect(isItemEmbargoedForViewer(item, null, endsAt ?? PUBLISHED_AT)).toBe(false);
    const heldNow = isItemEmbargoedForViewer(item, null, PUBLISHED_AT);
    if (heldNow) expect(isItemEmbargoedForViewer(item, null, new Date(endsAt!.getTime() - 60000))).toBe(true);
  });

  it('nextPublicReleaseAt names the first item to open, and nothing once all are open', () => {
    const list = items.map(([, item]) => item);
    expect(nextPublicReleaseAt(list, PUBLISHED_AT)).toEqual(after(5));
    expect(nextPublicReleaseAt(list, after(5))).toEqual(after(6));
    expect(nextPublicReleaseAt(list, after(6))).toEqual(after(12));
    expect(nextPublicReleaseAt(list, after(12))).toBeNull();
    expect(nextPublicReleaseAt([], PUBLISHED_AT)).toBeNull();
  });
});

it('online checkout follows the same rule', () => {
  const item = { ...switched, isActive: true, status: 'AVAILABLE', draftStatus: 'PUBLISHED', sale: { deletedAt: null } };
  expect(canViewerBuyItemOnline(item, viewer('SCOUT'), after(9))).toBe(false);
  expect(canViewerBuyItemOnline(item, viewer('SAGE'), after(9))).toBe(true);
  expect(canViewerBuyItemOnline(item, viewer('GRANDMASTER'), after(9))).toBe(true);
});
