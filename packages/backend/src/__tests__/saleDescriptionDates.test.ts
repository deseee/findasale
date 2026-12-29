/** The dates in the AI sale description prompt are the days the organizer picked. axios is stubbed: no paid call. */
process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';

const mockPost = jest.fn(async (..._args: any[]) => ({ data: { content: [{ text: 'A sale.' }], usage: {} } }));
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: unknown[]) => mockPost(...a), get: jest.fn() } }));
jest.mock('../lib/aiCostTracker', () => ({
  __esModule: true,
  estimateTokensForRequest: () => 100,
  isAICostCeilingExceeded: async () => false,
  isAIDailyCallCapAvailable: async () => true,
  trackAITokens: jest.fn(),
  trackAICall: jest.fn(async () => undefined),
  recordAnthropicUsageOrEstimate: jest.fn(async () => undefined),
}));

// Required after the env var and mocks (cloudAIService reads the key at module load).
const { generateSaleDescription } = require('../services/cloudAIService');

it.each([
  ['2026-12-18', '2026-12-20', 'December 18 through December 20'],
  ['2026-12-18', '2026-12-18', 'December 18 through December 18'],
])('%s to %s', async (startDate, endDate, expected) => {
  mockPost.mockClear();
  await generateSaleDescription({ title: 'Barn Sale', startDate, endDate });
  expect(mockPost.mock.calls[0][1].messages[0].content).toContain(`Sale runs ${expected}.`);
});
