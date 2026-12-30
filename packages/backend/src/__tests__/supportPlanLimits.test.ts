/**
 * The support assistant is told how many sales each plan can run at once: the numbers the server enforces, not a guess. And it
 * runs on ANTHROPIC_MODEL like the rest of the site: it named a model of its own, which was retired.
 */
const create = jest.fn(async (_request: { system: string; model: string }) => ({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
jest.mock('@anthropic-ai/sdk', () => ({ __esModule: true, default: class { messages = { create }; } }));
jest.mock('../lib/prisma', () => ({ prisma: { user: { findUnique: jest.fn(async () => ({ id: 'u', name: 'X', email: 'x@y.z', role: 'ADMIN', organizer: null, roleSubscriptions: [] })) } } }));
jest.mock('../lib/aiCostTracker', () => ({
  isAICostCeilingExceeded: async () => false, isAIDailyCallCapAvailable: async () => true, recordAnthropicUsageOrEstimate: async () => undefined, trackAICall: async () => undefined,
}));

process.env.ANTHROPIC_MODEL = 'model-of-the-site';
import { postSupportChat } from '../controllers/supportController';

it('names the limit of every plan, and uses the model of the site', async () => {
  const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test';
  const res: any = { status: () => res, json: (body: any) => { res.body = body; return res; } };
  await postSupportChat({ user: { id: 'u' }, body: { message: 'How many sales can I run?' } } as any, res);
  if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = key;
  expect(res.body).toMatchObject({ response: 'ok' });
  expect(create.mock.calls[0][0].model).toBe('model-of-the-site');
  expect(create.mock.calls[0][0].system).toContain('run at the same time: 1 on SIMPLE, 3 on PRO, no limit on TEAMS.');
});
