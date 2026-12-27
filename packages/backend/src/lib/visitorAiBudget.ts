/**
 * visitorAiBudget.ts: the daily allowance for AI features that are open to signed-out visitors (photo search and the
 * planning assistant).
 *
 * Signed-out use has a call allowance of its own, per feature and per UTC day (VISITOR_AI_DAILY_CAP, default 100), and
 * its cost is written to ApiUsageLog under its own service names. It is never added to the shared monthly counter
 * (ai:tokens:<month>, lib/aiCostTracker.ts), which is what organizers' photo tagging and listing tools draw on.
 * Callers still check isAICostCeilingExceeded() first: when that is reached, AI is off for everyone.
 */
import { redis } from './redis';
import { recordApiUsage, computeAnthropicCostUsd, ANTHROPIC_COST_PER_M_TOKENS } from './aiCostTracker';

export type VisitorAiFeature = 'visual_search' | 'planner';

const DEFAULT_DAILY_CAP = 100;
const DAY_TTL_SECONDS = 2 * 24 * 60 * 60;
/** Label + object + text detection, priced per image (see trackVisionCall in lib/aiCostTracker.ts). */
const VISION_COST_PER_IMAGE_USD = 0.00525;

export function visitorAiDailyCap(): number {
  const n = Number.parseInt(process.env.VISITOR_AI_DAILY_CAP ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DAILY_CAP;
}

/** Take one call from today's allowance. False when it is used up, or when it can't be counted. */
export async function takeVisitorAiCall(feature: VisitorAiFeature, now: Date = new Date()): Promise<boolean> {
  const key = `ai:visitor:${feature}:${now.toISOString().slice(0, 10)}`;
  try {
    const used = await redis.incrBy(key, 1, DAY_TTL_SECONDS);
    if (used <= visitorAiDailyCap()) return true;
    console.warn(`[visitorAi] daily allowance used up for ${feature} (VISITOR_AI_DAILY_CAP=${visitorAiDailyCap()})`);
    return false;
  } catch (err) {
    console.warn('[visitorAi] allowance counter unavailable, call refused:', err instanceof Error ? err.message : err);
    return false;
  }
}

export async function recordVisitorVisionCall(): Promise<void> {
  await recordApiUsage('google_vision:visitor_search', VISION_COST_PER_IMAGE_USD);
}

export async function recordVisitorPlannerCall(
  model: string,
  usage: { input_tokens?: number; output_tokens?: number } | null | undefined,
  estimatedTokens: number,
): Promise<void> {
  const cost = typeof usage?.input_tokens === 'number' && typeof usage?.output_tokens === 'number'
    ? computeAnthropicCostUsd(model, usage.input_tokens, usage.output_tokens)
    : (estimatedTokens / 1_000_000) * ANTHROPIC_COST_PER_M_TOKENS;
  await recordApiUsage('anthropic:visitor_planner', cost);
}
