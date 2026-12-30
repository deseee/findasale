/**
 * Names, titles and places that people type are shown as text in every email (2026-12-30). Each sender below is run with
 * markup in all of its text and its html is read back. Prisma, both mail rails and the push service are in memory.
 */
const X = `<img src=x>"'&`;
var mockSent: Array<{ subject: string; html: string; to: unknown; category?: string }> = [];
const mockRail = { emails: { send: jest.fn(async (m: any) => { mockSent.push(m); return { sent: true }; }) } };
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: mockRail }));
jest.mock('../lib/subscriberEmailService', () => ({ subscriberEmailService: mockRail }));
jest.mock('../services/suppressionService', () => ({
  suppressionService: { isSuppressed: jest.fn(async () => false), isHardSuppressed: jest.fn(async () => false) },
}));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../utils/webpush', () => ({ sendPushNotification: jest.fn(async () => undefined) }));
jest.mock('../controllers/unsubscribeController', () => ({
  generateUnsubscribeToken: jest.fn(async () => 'tok'),
  buildUnsubscribeLinks: jest.fn(async () => ({ webUrl: 'https://finda.sale/unsubscribe?token=tok', listUnsubscribeHeader: '<https://finda.sale/u>' })),
}));

const mockAnswers: Record<string, unknown> = {};
jest.mock('../lib/prisma', () => {
  // prisma.<model>.<method>() answers mockAnswers['<model>.<method>'], or an empty result.
  const model = (name: string) =>
    new Proxy({}, { get: (_t, method: string) => jest.fn(async () => (`${name}.${method}` in mockAnswers ? mockAnswers[`${name}.${method}`] : method === 'findMany' ? [] : method === 'count' ? 0 : null)) });
  return { prisma: new Proxy({}, { get: (_t, name: string) => (name === 'then' ? undefined : model(name)) }) };
});
jest.mock('../index', () => jest.requireMock('../lib/prisma'));

import { notifyMatchedBuyers } from '../services/buyerMatchService';
import { checkFollowsForNewSale } from '../services/smartFollowService';
import { notifyFollowersOfNewSale } from '../services/followerNotificationService';
import { checkAlertsForNewSale } from '../services/wishlistAlertService';
import { sendRefundConfirmationEmail } from '../services/refundService';
import { buildMonthlyTrendReportEmail } from '../templates/monthlyTrendReport';

const user = { id: 'u1', email: 'pat@shopper.net', name: X, role: 'USER', categoryInterests: [X], notificationPrefs: null as unknown, pushSubscriptions: [] };
const sale = {
  id: 's1', title: X, description: X, address: X, city: X, state: X, zip: X, startDate: new Date(), endDate: new Date(Date.now() + 86400000), sourceName: null, organizerId: 'o1',
  lat: null, lng: null, tags: [], status: 'PUBLISHED', organizer: { timezone: 'America/Detroit', businessName: X },
  items: [{ id: 'i1', title: X, category: X, price: 5, status: 'AVAILABLE' }],
};

beforeEach(() => {
  mockSent = [];
  for (const k of Object.keys(mockAnswers)) delete mockAnswers[k];
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

/** One email went out, and nothing in it that someone typed became markup. */
function readsAsText(html: string = mockSent[0]?.html): void {
  expect(html).toContain('&lt;img src=x&gt;&quot;&#39;&amp;');
  expect(html).not.toContain('<img src=x>');
  expect(html).not.toContain('"\'&"');
}

it('a new sale for matched buyers', async () => {
  Object.assign(mockAnswers, { 'sale.findUnique': sale, 'user.findMany': [user], 'user.findUnique': user, 'follow.findUnique': { id: 'f1' }, 'purchase.findFirst': { id: 'p1' } });
  await notifyMatchedBuyers('s1');
  expect(mockSent).toHaveLength(1);
  readsAsText();
});

describe('a new sale for followers', () => {
  const organizer = (key: string, prefs: unknown = null) => ({ businessName: X, timezone: 'America/Detroit', [key]: [{ notifyEmail: true, notifyPush: false, user: { ...user, notificationPrefs: prefs } }] });

  it('is text in both emails', async () => {
    mockAnswers['organizer.findUnique'] = organizer('smartFollowers');
    await checkFollowsForNewSale(sale as any);
    readsAsText();
    mockAnswers['organizer.findUnique'] = organizer('followers');
    await notifyFollowersOfNewSale(sale as any);
    readsAsText(mockSent[1].html);
  });

  it('is not sent to someone who switched these emails off', async () => {
    const off = { emailNewSalesFromFollowed: false };
    mockAnswers['organizer.findUnique'] = { ...organizer('smartFollowers', off), ...organizer('followers', off) };
    await checkFollowsForNewSale(sale as any);
    await notifyFollowersOfNewSale(sale as any);
    expect(mockSent).toEqual([]);
  });
});

it('a wishlist match', async () => {
  Object.assign(mockAnswers, { 'sale.findUnique': sale, 'wishlistAlert.findMany': [{ id: 'a1', name: X, query: {}, user }] });
  await checkAlertsForNewSale('s1');
  expect(mockSent).toHaveLength(1);
  readsAsText();
});

it('a refund', () => {
  sendRefundConfirmationEmail({ toEmail: 'pat@shopper.net', buyerName: X, refundAmount: 5, wasCapped: false, itemTitle: X, organizerBusinessName: X } as any);
  readsAsText();
});

it('the monthly report', () => {
  const { html } = buildMonthlyTrendReportEmail(
    { organizerName: X, crawlerVisitCount: 1, crawlerBreakdown: {}, priorMonthCrawlerVisitCount: 0, indexedSaleCount: 1, priorMonthIndexedSaleCount: 0, saleCities: [X], periodLabel: 'November' } as any,
    'https://finda.sale', 'https://finda.sale/unsubscribe?token=tok',
  );
  readsAsText(html);
});

describe('no email template puts typed text in its html as it is', () => {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const root = path.join(__dirname, '..');
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (
    e.isDirectory() ? (e.name === '__tests__' ? [] : files(path.join(dir, e.name))) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []
  ));
  // `>${sale.title}<`, `Hi ${user.name},` and the like, unless it is inside escapeHtml().
  const raw = /(?:>|Hi |from |for |📍 |🕐 )\$\{[\w.?!]*\b(?:title|name|businessName|buyerName|organizerName|saleTitle|saleName|city|address|category|line)\b(?: \|\| '[^']*')?\}/;

  // Text of ours, or html that its builder already escaped.
  const ours: Record<string, string[]> = {
    'services/consignorEmailService.ts': ['line'],
    'services/emailTemplateService.ts': ['opts.title'], // buildHero takes html, see EmailOptions
    'services/onboardingEmailService.ts': ['s.title'], // the fixed setup steps
  };
  const senders = files(root).map((f) => ({ rel: path.relative(root, f), text: fs.readFileSync(f, 'utf8') }))
    .filter(({ text }) => /emails\.send\(|buildEmail\(|baseWrapper\(/.test(text));

  it('finds the senders', () => expect(senders.length).toBeGreaterThan(40));

  it.each(senders.map((s) => [s.rel, s.text]))('%s', (rel, text) => {
    // These hold text that was escaped where it was read.
    const escaped = new Set([...text.matchAll(/const (\w+) = escapeHtml\(/g)].map((m) => m[1]).concat(ours[rel] ?? []));
    const found = text.split('\n').filter((l) => {
      const hit = raw.exec(l);
      if (!hit || !/<\w+[ >]|<\/\w+>|^\s*Hi /.test(l)) return false;
      return !escaped.has(/\$\{([\w.]*)/.exec(hit[0])![1]);
    });
    expect(found.map((l) => l.trim().slice(0, 160))).toEqual([]);
  });
});
