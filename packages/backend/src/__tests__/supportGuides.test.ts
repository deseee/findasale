/** The support chat answers from the guides on the site (services/supportGuides.ts). */
import fs from 'fs';

const create = jest.fn(async (_request: { system: string }) => ({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
jest.mock('@anthropic-ai/sdk', () => ({ __esModule: true, default: class { messages = { create }; } }));
jest.mock('../lib/prisma', () => ({ prisma: { user: { findUnique: async () => ({ id: 'g', name: 'X', email: 'x@y.z', role: 'ADMIN', organizer: null, roleSubscriptions: [] }) } } }));
jest.mock('../lib/aiCostTracker', () => ({
  isAICostCeilingExceeded: async () => false, isAIDailyCallCapAvailable: async () => true, recordAnthropicUsageOrEstimate: async () => undefined, trackAICall: async () => undefined,
}));

import { postSupportChat } from '../controllers/supportController';
import { guideSection, guidesFor } from '../services/supportGuides';
import { buildSupportGuides, OUT } from '../../scripts/buildSupportGuides';

async function promptFor(message: string): Promise<string> {
  create.mockClear();
  const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test';
  const res: any = { status: () => res, json: () => res };
  await postSupportChat({ user: { id: 'g' }, body: { message } } as any, res);
  if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = key;
  return create.mock.calls[0][0].system;
}

it('the copy the server carries is the guides as they are now (npx tsx scripts/buildSupportGuides.ts)', () => {
  expect(fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n')).toBe(buildSupportGuides());
});

it.each([
  ['How do I take a payment at the register on sale day?', 'run-the-pos'],
  ['How do I list items on eBay?', 'list-items-on-ebay'],
  ['Can shoppers hold an item?', 'holds-for-shoppers'],
  ['How do I print yard signs with QR codes?', 'yard-signs-and-qr-codes'],
  ['How do I connect Square?', 'connect-square'],
])('"%s" is answered from the guide %s', async (question, slug) => {
  expect(guidesFor(question)[0].slug).toBe(slug);
  expect(await promptFor(question)).toContain(`<guide name="${slug}"`);
});

it('sends no guide with small talk, and never more than three short ones', async () => {
  expect(await promptFor('Hello there, thanks!')).not.toContain('<guide ');
  const everything = guidesFor('photos prices holds auctions square pos flyers qr refunds payouts ebay');
  expect(everything).toHaveLength(3);
  expect(guideSection('photos prices holds auctions square pos flyers qr refunds payouts ebay').length).toBeLessThan(17_000);
});
