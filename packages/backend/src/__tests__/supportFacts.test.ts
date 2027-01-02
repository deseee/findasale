/**
 * The support chat told an organizer to email support to open a closed sale again, which is a button on the dashboard
 * (2026-12-30). What it is told now is held to the pages and the rules of the server.
 */
import fs from 'fs';
import path from 'path';

const create = jest.fn(async (_request: { system: string }) => ({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
jest.mock('@anthropic-ai/sdk', () => ({ __esModule: true, default: class { messages = { create }; } }));
const findUnique = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: { user: { findUnique: () => findUnique() } } }));
jest.mock('../lib/aiCostTracker', () => ({
  isAICostCeilingExceeded: async () => false, isAIDailyCallCapAvailable: async () => true, recordAnthropicUsageOrEstimate: async () => undefined, trackAICall: async () => undefined,
}));

import { postSupportChat } from '../controllers/supportController';
import { SUPPORT_FACTS } from '../services/supportFacts';

const frontend = (file: string) => fs.readFileSync(path.join(__dirname, '../../../frontend', file), 'utf8');

async function promptFor(user: Record<string, unknown>): Promise<string> {
  findUnique.mockResolvedValue({ id: 'u', name: 'X', email: 'x@y.z', role: 'ORGANIZER', organizer: null, roleSubscriptions: [], ...user });
  create.mockClear();
  const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test';
  const res: any = { status: () => res, json: (body: any) => { res.body = body; return res; } };
  await postSupportChat({ user: { id: 'u' }, body: { message: 'How do I reopen my sale?' } } as any, res);
  if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = key;
  return create.mock.calls[0][0].system;
}

it('the chat gets the facts, is told not to make anything up, and hears which plan it is', async () => {
  const teams = await promptFor({ organizer: { subscriptionTier: 'TEAMS' } });
  expect(teams).toContain(SUPPORT_FACTS);
  expect(teams).toMatch(/Never make up a page, button, rule, price, deadline or process/);
  expect(teams).toMatch(/say that you are not sure and suggest support@finda\.sale/);
  expect(teams).toContain('- Plan: TEAMS');
  expect(await promptFor({ organizer: { subscriptionTier: 'PRO' } })).toContain('- Plan: PRO');
  expect(await promptFor({ roleSubscriptions: [{ role: 'SHOPPER', subscriptionTier: 'SIMPLE' }, { role: 'ORGANIZER', subscriptionTier: 'PRO' }] })).toContain('- Plan: PRO');
});

it('a closed sale is reopened by its organizer, not by support', () => {
  const reopening = SUPPORT_FACTS.split('\n').find((line) => line.startsWith('- Reopening'))!;
  for (const fact of ['"Past Sales" on the dashboard', '"Edit Sale"', 'Storefronts', 'verified email', "plan's number of sales", '"Publish without items?"', 'set new dates']) {
    expect(reopening).toContain(fact);
  }
  expect(reopening).not.toMatch(/support/i);
  expect(SUPPORT_FACTS).toContain('on every plan, without contacting support');
});

it('gives the deadlines the server goes by', () => {
  expect(SUPPORT_FACTS).toContain('until 48 hours after the sale ends');
  expect(SUPPORT_FACTS).toContain('30 days from the payment');
  expect(SUPPORT_FACTS).toContain('up to 3 times for one purchase');
  expect(SUPPORT_FACTS).toContain('within 30 days of the purchase, or within 30 days of approving a return');
});

/** Every name in quotes, and the pages it is on. */
const NAMES: Record<string, string[]> = {
  'Close Sale': ['pages/organizer/dashboard.tsx'],
  'Close Early': ['pages/organizer/edit-sale/[id].tsx'],
  'Edit Sale': ['pages/organizer/edit-sale/[id].tsx'],
  Reopen: ['pages/organizer/dashboard.tsx', 'pages/organizer/edit-sale/[id].tsx'],
  'Past Sales': ['pages/organizer/dashboard.tsx'],
  'Publish without items?': ['components/PublishWithoutItemsDialog.tsx'],
  'Save Changes': ['pages/organizer/edit-sale/[id].tsx'],
  Delete: ['pages/organizer/sales.tsx'],
  'Manage Sales': ['pages/organizer/sales.tsx'],
  'Delete Sale': ['pages/organizer/edit-sale/[id].tsx'],
  'Request Return': ['components/ReceiptCard.tsx'],
  Approve: ['components/OrganizerReturnRequests.tsx'],
  Decline: ['components/OrganizerReturnRequests.tsx'],
  'Return requests': ['components/OrganizerReturnRequests.tsx'],
  Orders: ['pages/organizer/orders.tsx'],
  Refund: ['pages/organizer/payouts.tsx', 'pages/organizer/orders.tsx'],
  Payouts: ['pages/organizer/payouts.tsx'],
  Settings: ['pages/organizer/settings.tsx'],
  Payments: ['pages/organizer/settings.tsx'],
  'Connect Square': ['pages/organizer/settings.tsx'],
  'Square is not connected': ['pages/organizer/settings.tsx'],
  'Connect Square again': ['pages/organizer/settings.tsx'],
};

it('every page and button it names is on the site', () => {
  const quoted = [...SUPPORT_FACTS.matchAll(/"([^"]+)"/g)].map((m) => m[1].replace(/,$/, ''));
  expect([...new Set(quoted)].sort()).toEqual(Object.keys(NAMES).sort());
  for (const [name, files] of Object.entries(NAMES)) {
    // As text between tags, or as a string a button shows: not only in a comment.
    const shown = new RegExp(`(?:>\\s*|['"\`]|\\n\\s*)${name.replace(/[?]/g, '\\?')}(?:\\s*<|['"\`]|\\s*\\n|\\{| \\{)`, 'i');
    for (const file of files) expect([file, name, shown.test(frontend(file))]).toEqual([file, name, true]);
  }
});
