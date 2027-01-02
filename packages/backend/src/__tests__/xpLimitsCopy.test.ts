/**
 * The XP limits members read (Guild Primer and guides) are the ones the code applies. The numbers come from the code, so a
 * limit that changes without its text fails here.
 */
import fs from 'fs';
import path from 'path';

jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn() }));

import { DAILY_XP_CAPS, MONTHLY_XP_CAPS, RANK_EARLY_ACCESS_HOURS, XP_AWARDS } from '../services/xpService';
import { SETTLE_DAYS } from '../services/referralPurchaseProof';
import { getRankBenefits } from '../utils/rankUtils';

const frontend = path.join(__dirname, '../../../frontend');
const read = (file: string) => fs.readFileSync(path.join(frontend, file), 'utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const guide = (name: string) => read(`data/guides/entries/${name}.ts`);
const m = MONTHLY_XP_CAPS;

it('the Guild Primer gives every limit next to what it limits', () => {
  const primer = read('pages/shopper/guild-primer.tsx');
  /** The text from a row's name on, about as long as a row. */
  const row = (name: string) => primer.slice(primer.indexOf(` ${name} `), primer.indexOf(` ${name} `) + 260);
  expect(row('Treasure Hunt clue scan')).toContain(`Max ${DAILY_XP_CAPS.TREASURE_HUNT_SCAN} XP a day and ${m.TREASURE_HUNT_SCAN} XP/month`);
  expect(row('Treasure Hunt completion')).toContain(`Max ${m.TREASURE_HUNT_COMPLETION} XP/month`);
  expect(row('Appraisal selected')).toContain(`Max ${DAILY_XP_CAPS.APPRAISAL_SELECTED} XP a day and ${m.APPRAISAL_SELECTED} XP/month`);
  expect(row('Referral. Friend signs up')).toContain(`Max ${m.REFERRAL_SIGNUP} XP/month`);
  expect(row("Referral. Organizer's first sale")).toContain(`Max ${m.REFERRAL_ORG_FIRST_SALE} XP/month`);
  expect(row('Fulfill a bounty')).toContain(`Max ${m.BOUNTY_FULFILLMENT_SHOPPER} XP/month`);
  expect(row('Sale published')).toContain('One-time');
  expect(primer).toContain(`up to 150 XP a day and ${m.TRAIL} XP a month`);
  expect(primer).toContain(`Sage shoppers see Legendary items ${RANK_EARLY_ACCESS_HOURS.SAGE} hours before everyone else. Grandmasters get ${RANK_EARLY_ACCESS_HOURS.GRANDMASTER} hours`);
});

it('and so do the guides', () => {
  expect(guide('crews')).toContain(`one Crew Invasion payout per day and ${m.CREW_INVASION} XP a month`);
  expect(guide('introduce-an-organizer')).toContain(`up to ${m.REFERRAL_ORG_FIRST_SALE} a month`);
  expect(guide('refer-a-friend')).toContain(`${m.REFERRAL_SIGNUP} XP a month for friends signing up, and ${m.REFERRAL_ACTIVITY} XP a month`);
  expect(guide('treasure-trails-shopper')).toContain(`up to 150 XP a day and ${m.TRAIL} XP a month`);
  expect(guide('earn-xp-for-free')).toContain(`up to ${DAILY_XP_CAPS.TREASURE_HUNT_SCAN} XP a day, and Treasure Trails up to 150`);
  expect(read('components/TreasureHuntQRManager.tsx')).toContain(`earns a ${XP_AWARDS.TREASURE_HUNT_COMPLETION} XP bonus`);
});

it('where the XP for a friend\'s purchase is promised, so is the wait for it', () => {
  const primer = read('pages/shopper/guild-primer.tsx');
  expect(primer).toContain(`makes their first purchase = ${XP_AWARDS.REFERRAL_FIRST_PURCHASE} XP, enough for Scout. It is added ${SETTLE_DAYS} days after they buy.`);
  expect(primer).toContain(`Added ${SETTLE_DAYS} days after the purchase, if it was not refunded`);
  expect(guide('refer-a-friend')).toContain(`It is added ${SETTLE_DAYS} days after your friend's purchase`);
  expect(guide('refer-a-friend')).toContain(`The XP is added ${SETTLE_DAYS} days after your friend's first completed purchase`);
});

it('holds and early access go by rank, and the guides say so', () => {
  const [starter, top] = [getRankBenefits('INITIATE'), getRankBenefits('GRANDMASTER')];
  expect(guide('hunt-pass')).toContain(`goes by your rank, not by the pass: ${starter.holdDurationMinutes} minutes when you start, up to ${top.holdDurationMinutes} minutes`);
  const hours = (['SCOUT', 'RANGER', 'SAGE', 'GRANDMASTER'] as const).map((rank) => getRankBenefits(rank).legendaryEarlyAccessHours);
  expect(guide('how-ranks-work')).toContain(`Scouts wait ${hours[0]} hour less, Rangers ${hours[1]}, Sages ${hours[2]} and Grandmasters ${hours[3]}`);
});
