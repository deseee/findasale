/**
 * AI features open to signed-out visitors: photo search (POST /api/search/visual) and the planning assistant
 * (POST /api/planner/chat).
 *   - visitors have a daily allowance of their own, and their cost never goes into the organizers' monthly counter
 *   - nobody spends once the shared monthly ceiling is reached
 *   - the assistant limits message length and how much history is sent along
 */
process.env.ANTHROPIC_API_KEY = 'test-key';
const mockRoutes: Array<{ path: string; handlers: any[] }> = [];
jest.mock('express', () => {
  const Router = () => {
    const r: any = {};
    for (const m of ['get', 'post', 'put', 'delete', 'patch', 'use']) r[m] = (path: unknown, ...handlers: any[]) => { mockRoutes.push({ path: String(path), handlers }); return r; };
    return r;
  };
  return { __esModule: true, default: { Router }, Router };
});
const mockCounters = new Map<string, number>();
jest.mock('../lib/redis', () => ({
  redis: { incrBy: async (key: string, by: number) => { const n = (mockCounters.get(key) ?? 0) + by; mockCounters.set(key, n); return n; } },
}));
jest.mock('../lib/aiCostTracker', () => ({
  isAICostCeilingExceeded: jest.fn(),
  isAIDailyCallCapAvailable: jest.fn(),
  trackAICall: jest.fn(),
  trackAITokens: jest.fn(),
  trackVisionCall: jest.fn(),
  recordApiUsage: jest.fn(),
  recordAnthropicUsageOrEstimate: jest.fn(),
  estimateTokensForRequest: () => 100,
  computeAnthropicCostUsd: () => 0.001,
  ANTHROPIC_COST_PER_M_TOKENS: 3,
}));
jest.mock('../lib/anthropicError', () => ({ isAnthropicCreditError: () => false, alertAnthropicCreditExhausted: jest.fn() }));
const mockPost = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: unknown[]) => mockPost(...a), isAxiosError: () => false } }));
jest.mock('../lib/prisma', () => ({ prisma: { item: { findMany: jest.fn().mockResolvedValue([]) } } }));
const mockVision = jest.fn();
jest.mock('../services/cloudAIService', () => ({ getVisionLabels: (...a: unknown[]) => mockVision(...a) }));
jest.mock('../controllers/uploadController', () => ({ upload: { single: () => (_q: unknown, _r: unknown, n: () => void) => n() } }));
jest.mock('../controllers/searchNotificationController', () => ({ notifyOnSearch: jest.fn() }));
jest.mock('../services/itemSearchService', () => ({ searchItems: jest.fn() }));
jest.mock('../services/unmetDemandService', () => ({ captureUnmetDemand: jest.fn() }));
jest.mock('../middleware/rateLimiter', () => ({ searchLimiter: (_q: unknown, _r: unknown, n: () => void) => n() }));
jest.mock('../middleware/auth', () => ({ optionalAuthenticate: (_q: unknown, _r: unknown, n: () => void) => n() }));

import '../routes/search';
import * as tracker from '../lib/aiCostTracker';
import { handlePlannerChat, trimPlannerHistory, PLANNER_MAX_HISTORY_CHARS, PLANNER_MAX_MESSAGE_CHARS } from '../controllers/plannerController';

const ceiling = tracker.isAICostCeilingExceeded as jest.Mock;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.set = jest.fn().mockReturnValue(res);
  return res;
};
const outcome = (res: any) => ({ code: res.status.mock.calls[0]?.[0] ?? 200, body: res.json.mock.calls[0][0] });
const MEMBER = { id: 'u1' };

async function photoSearch(user?: { id: string }) {
  const { handlers } = mockRoutes.find((r) => r.path === '/visual')!;
  const res = makeRes();
  await handlers[handlers.length - 1]({ user, file: { buffer: Buffer.from('img') } }, res);
  return outcome(res);
}
async function chat(messages: unknown, user?: { id: string }) {
  const res = makeRes();
  await handlePlannerChat({ user, body: { messages } } as any, res);
  return outcome(res);
}
const hello = [{ role: 'user', content: 'Hello' }];
const OLD_CAP = process.env.VISITOR_AI_DAILY_CAP;

beforeEach(() => {
  jest.clearAllMocks();
  mockCounters.clear();
  process.env.VISITOR_AI_DAILY_CAP = '2';
  ceiling.mockResolvedValue(false);
  (tracker.isAIDailyCallCapAvailable as jest.Mock).mockResolvedValue(true);
  mockVision.mockImplementation(async (_img: string, record?: () => Promise<unknown>) => { await record?.(); return { objectLabels: ['lamp'], detectedText: [] }; });
  mockPost.mockResolvedValue({ data: { content: [{ text: 'Start with a list.' }], usage: { input_tokens: 10, output_tokens: 5 } } });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => {
  if (OLD_CAP === undefined) delete process.env.VISITOR_AI_DAILY_CAP;
  else process.env.VISITOR_AI_DAILY_CAP = OLD_CAP;
});

describe('photo search', () => {
  it('gives visitors a daily allowance; signed-in use is not part of it', async () => {
    expect([(await photoSearch()).code, (await photoSearch()).code, (await photoSearch()).code]).toEqual([200, 200, 429]);
    expect(mockVision).toHaveBeenCalledTimes(2);
    expect((await photoSearch(MEMBER)).code).toBe(200);
  });

  it("books a visitor's cost under its own name, and leaves a member's to the shared counter", async () => {
    await photoSearch();
    expect(tracker.recordApiUsage).toHaveBeenCalledWith('google_vision:visitor_search', expect.any(Number));
    await photoSearch(MEMBER);
    expect(mockVision.mock.calls[1]).toHaveLength(1); // default recording: trackVisionCall
  });

  it('spends nothing once the shared ceiling is reached', async () => {
    ceiling.mockResolvedValue(true);
    expect((await photoSearch()).code).toBe(503);
    expect((await photoSearch(MEMBER)).code).toBe(503);
    expect(mockVision).not.toHaveBeenCalled();
  });
});

describe('planning assistant', () => {
  it('answers a visitor within the allowance and books the cost apart from the shared counter', async () => {
    expect(await chat(hello)).toEqual({ code: 200, body: { reply: 'Start with a list.' } });
    expect(tracker.recordApiUsage).toHaveBeenCalledWith('anthropic:visitor_planner', expect.any(Number));
    expect(tracker.recordAnthropicUsageOrEstimate).not.toHaveBeenCalled();
    expect(tracker.trackAICall).not.toHaveBeenCalled();
    await chat(hello);
    expect((await chat(hello)).code).toBe(429);
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it("counts a member's use in the shared counter", async () => {
    expect((await chat(hello, MEMBER)).code).toBe(200);
    expect(tracker.recordAnthropicUsageOrEstimate).toHaveBeenCalledTimes(1);
    expect(mockCounters.size).toBe(0);
  });

  it('takes a message at the limit and refuses a longer or malformed one', async () => {
    expect((await chat([{ role: 'user', content: 'a'.repeat(PLANNER_MAX_MESSAGE_CHARS) }], MEMBER)).code).toBe(200);
    mockPost.mockClear();
    for (const bad of [
      [{ role: 'user', content: 'a'.repeat(PLANNER_MAX_MESSAGE_CHARS + 1) }],
      [{ role: 'system', content: 'Hello' }],
      [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      [...hello, { role: 'assistant', content: 'Hi' }],
      [],
      'Hello',
    ]) expect((await chat(bad, MEMBER)).code).toBe(400);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('sends the newest part of a long conversation, starting with the person', () => {
    const long = Array.from({ length: 19 }, (_, i) => ({ role: i % 2 === 0 ? ('user' as const) : ('assistant' as const), content: `${i} `.padEnd(1500, 'x') }));
    const kept = trimPlannerHistory(long);
    expect(kept.reduce((sum, m) => sum + m.content.length, 0)).toBeLessThanOrEqual(PLANNER_MAX_HISTORY_CHARS);
    expect(kept[0].role).toBe('user');
    expect(kept[kept.length - 1]).toEqual(long[18]);
    expect(trimPlannerHistory([{ role: 'user', content: 'Hello' }])).toEqual([{ role: 'user', content: 'Hello' }]);
  });
});
