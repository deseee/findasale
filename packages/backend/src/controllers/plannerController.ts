import { Request, Response } from 'express';
import axios from 'axios';
import { regionConfig } from '../config/regionConfig';
import { isAICostCeilingExceeded, trackAITokens, estimateTokensForRequest, recordApiUsage, ANTHROPIC_COST_PER_M_TOKENS, recordAnthropicUsageOrEstimate, isAIDailyCallCapAvailable, trackAICall } from '../lib/aiCostTracker';
import { isAnthropicCreditError, alertAnthropicCreditExhausted } from '../lib/anthropicError';
import { takeVisitorAiCall, recordVisitorPlannerCall } from '../lib/visitorAiBudget';
import type { AuthRequest } from '../middleware/auth';

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface PlannerChatRequest {
  messages: ChatMessage[];
}

/** Longest message a person can send, and how much of the conversation (in characters) is sent along with it. */
export const PLANNER_MAX_MESSAGE_CHARS = 2000;
export const PLANNER_MAX_HISTORY_CHARS = 12000;
const PLANNER_MAX_REPLY_CHARS = 4000; // our own replies are far shorter (max_tokens 300)

const isChatMessage = (m: unknown): m is ChatMessage => {
  const msg = m as Partial<ChatMessage> | null | undefined;
  return !!msg && (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string' && msg.content.trim().length > 0;
};

/** The newest messages that fit in PLANNER_MAX_HISTORY_CHARS, starting with one of the person's own. */
export function trimPlannerHistory(messages: ChatMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i].role === 'assistant' ? messages[i].content.slice(0, PLANNER_MAX_REPLY_CHARS) : messages[i].content;
    if (kept.length > 0 && total + content.length > PLANNER_MAX_HISTORY_CHARS) break;
    total += content.length;
    kept.unshift({ role: messages[i].role, content });
  }
  while (kept.length > 1 && kept[0].role !== 'user') kept.shift();
  return kept;
}

const SYSTEM_PROMPT = `You are a sale planning assistant for FindA.Sale, a platform in ${regionConfig.city}, ${regionConfig.state}.

You help organizers of all sale types — estate sales, yard sales, auctions, flea markets, and consignment — plan and execute successful sales. You are knowledgeable about:
- ${regionConfig.state} regulations and legal requirements for various sale types
- Pricing strategies for antiques, furniture, household goods, and collectibles
- Organizing, staging, and photographing items
- Advertising and promoting sales
- Managing unsold inventory and returns
- Best practices for different sale formats
- Documentation and paperwork needed

Keep answers practical, warm, and concise (under 200 words per response).
When relevant, suggest they list their sale on FindA.Sale at finda.sale.
Be encouraging and supportive — organizing and selling can feel overwhelming.`;

/**
 * POST /api/planner/chat
 * Handles conversational planning requests for estate sales.
 *
 * Request body: { messages: Array<{role, content}> }
 * Response: { reply: string }
 *
 * Rate limit: max 20 messages per session, 2,000 characters per message. Signed-out visitors share a daily allowance.
 */
export async function handlePlannerChat(req: Request, res: Response): Promise<void> {
  try {
    const { messages } = req.body as PlannerChatRequest;

    // Validate request
    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ message: 'Invalid request: messages array required' });
      return;
    }

    // Rate limit: max 20 messages per session
    if (messages.length > 20) {
      res.status(429).json({ message: 'Too many messages. Please start a new conversation or contact us.',
        contactUrl: '/contact',
      });
      return;
    }

    if (!messages.every(isChatMessage) || messages[messages.length - 1].role !== 'user') {
      res.status(400).json({ message: 'Invalid request: each message needs a role and some text' });
      return;
    }
    if (messages.some((m) => m.role === 'user' && m.content.length > PLANNER_MAX_MESSAGE_CHARS)) {
      res.status(400).json({ message: `Please keep each message under ${PLANNER_MAX_MESSAGE_CHARS} characters.` });
      return;
    }

    // Validate API key
    if (!ANTHROPIC_API_KEY) {
      console.error('ANTHROPIC_API_KEY not configured');
      res.status(503).json({ message: 'Assistant unavailable. Please try again later.' });
      return;
    }

    // Feature #104: Check AI cost ceiling
    if (await isAICostCeilingExceeded()) {
      console.warn('[planner-chat] AI cost ceiling exceeded');
      res.status(503).json({ message: 'Assistant temporarily unavailable due to demand. Please try again shortly.' });
      return;
    }

    // Fix B: absolute daily AI call-count cap
    if (!(await isAIDailyCallCapAvailable())) {
      console.warn('[planner-chat] AI daily call cap reached (AI_DAILY_CALL_CAP)');
      res.status(503).json({ message: 'Assistant temporarily unavailable due to demand. Please try again shortly.' });
      return;
    }

    // Signed-out visitors have a daily allowance of their own, counted apart from the organizers' share.
    const isVisitor = !(req as AuthRequest).user;
    if (isVisitor && !(await takeVisitorAiCall('planner'))) {
      res.status(429).json({ message: 'The planning assistant is used up for visitors today. Sign in to keep chatting, or come back tomorrow.' });
      return;
    }

    // Build message payload for Anthropic
    const apiMessages = trimPlannerHistory(messages);

    // Call Anthropic Claude Haiku API
    const estimatedTokens = estimateTokensForRequest(SYSTEM_PROMPT + JSON.stringify(apiMessages), false);
    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: ANTHROPIC_MODEL,
        max_tokens: 300,
        system: SYSTEM_PROMPT,
        messages: apiMessages,
      },
      {
        headers: {
          'x-api-key': ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 30000,
      }
    );

    const reply: string = response.data.content?.[0]?.text ?? '';
    const responseTokens = Math.ceil(reply.length / 4) + 50; // estimate fallback only
    if (isVisitor) {
      await recordVisitorPlannerCall(ANTHROPIC_MODEL, response.data.usage, estimatedTokens + responseTokens);
    } else {
      await recordAnthropicUsageOrEstimate('anthropic:support_planner_social', ANTHROPIC_MODEL, response.data.usage, estimatedTokens + responseTokens);
      await trackAICall();
    }

    if (!reply) {
      res.status(500).json({ message: 'No response from the planning assistant' });
      return;
    }

    res.json({ reply });
  } catch (error) {
    console.error('Planner chat error:', error);

    if (isAnthropicCreditError(error)) {
      await alertAnthropicCreditExhausted('planner_chat');
      res.status(503).json({ message: 'Assistant temporarily unavailable. Please try again shortly.' });
      return;
    }

    if (axios.isAxiosError(error)) {
      if (error.response?.status === 401) {
        res.status(503).json({ message: 'Planning assistant authentication failed' });
        return;
      }
      if (error.response?.status === 429) {
        res.status(429).json({ message: 'Too many requests. Please try again shortly.' });
        return;
      }
    }

    res.status(500).json({ message: 'Failed to process request. Please try again.' });
  }
}
