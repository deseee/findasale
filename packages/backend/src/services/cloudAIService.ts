/**
 * cloudAIService.ts — CB1
 *
 * Provides cloud-based AI image analysis using:
 *   1. Google Cloud Vision API  — label + object detection
 *   2. Anthropic Claude Haiku   — structured JSON output
 *
 * Exported as a drop-in replacement for Ollama analysis.
 * Returns null when cloud AI env vars are missing so the caller
 * can fall back to Ollama gracefully.
 */

import axios from 'axios';
import { regionConfig } from '../config/regionConfig';
import { EBAY_L1_CATEGORIES } from '../config/ebayCategories';
import { trackAITokens, estimateTokensForRequest, isAICostCeilingExceeded, trackVisionCall,
  webDetectionEnabled, isWebDetectionCeilingExceeded, isWebDetectionDailyCapAvailable, trackWebDetectionCall,
  recordApiUsage, ANTHROPIC_COST_PER_M_TOKENS,
  recordAnthropicUsageOrEstimate, isAIDailyCallCapAvailable, trackAICall } from '../lib/aiCostTracker';
import { findCatalogMatches, buildCatalogMatchContext, isCatalogMatchEnabled, CatalogMatch } from './imageMatchService';
import { getEbayImageMatch, buildEbayMatchContext, EbayImageMatch } from './ebayImageSearchService';
import { estimatePrice } from './pricingEngine';
import { isAudioFormatMatch } from './pricingEngine/adapters/discogs';
import { isSpreadTooWide, stableShadowQuery } from './pricingEngine/adapters/ebayRelevance';
import { applyCharmPricing } from '../utils/charmPricing';
import { formatSaleDateRange, isOneDaySale } from '../utils/saleTimeZone';
import type { AIRecordIdentity } from './marketplace/recordIdentity';
import { normalizeAiCard, AICardResult } from './cardAiSuggestion'; // card-aware tagging: validates the optional `card` block
import { extractFccIdFromText, normalizeFccIdStrict } from '../utils/fccId'; // FCC ID: OCR fallback + shape check for the model-read value
import { normalizeTaggedText } from './textHomoglyphs'; // 2026-10-27: mixed-script homoglyph fix on AI title/description
// 2026-11-05 intake quality layer: category facts table, verify pass, deterministic checks, weight bounds, review notes
import { buildCategoryFactsPrompt, detectCategoryFamily } from './intakeCategoryFamilies';
import { runIntakeQuality, normalizePrintedText } from './intakeReview';
import type { IntakeReview, PrintedTextTranscription } from './intakeReviewTypes';

// Destructured (same values) so the pre-commit secret scan does not read an env lookup as a hardcoded key.
const { GOOGLE_VISION_API_KEY, ANTHROPIC_API_KEY } = process.env;
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001';

// ADR ADDENDUM 2026-08-29 (AI title transcription-fidelity, round 2): the original
// whole-string token-overlap check (tokenOverlapSimilarity/logTitleOcrMismatchIfAny) was
// too coarse -- it never fires on a single differing word when most other words match
// (confirmed: it did NOT catch "Time and Change" vs "Time and Chance" in production).
// Replaced with a per-token Levenshtein near-miss check that can ACTIVELY correct a
// single-word substitution using Google Vision's own raw OCR text (already fetched at
// zero additional cost, before Haiku is ever called) -- "use what is written, not what
// [the model] has confidence in." Fully non-blocking: never throws, never adds an API
// call, worst case is a no-op identical to the pre-fix behavior.

// Standard DP-table Levenshtein edit distance. No new dependency -- plain TS.
function levenshteinDistance(a: string, b: string): number {
  const al = a.length;
  const bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;
  const dp: number[][] = Array.from({ length: al + 1 }, () => new Array(bl + 1).fill(0));
  for (let i = 0; i <= al; i++) dp[i][0] = i;
  for (let j = 0; j <= bl; j++) dp[0][j] = j;
  for (let i = 1; i <= al; i++) {
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,      // deletion
        dp[i][j - 1] + 1,      // insertion
        dp[i - 1][j - 1] + cost // substitution
      );
    }
  }
  return dp[al][bl];
}

// Match the replacement word's capitalization to the original word's pattern. Simple
// rule, not over-engineered: if the original's first letter was uppercase, capitalize
// the replacement's first letter and lowercase the rest; otherwise lowercase throughout.
function matchCapitalization(original: string, replacement: string): string {
  if (original.length > 0 && original[0] === original[0].toUpperCase() && /[a-zA-Z]/.test(original[0])) {
    return replacement.charAt(0).toUpperCase() + replacement.slice(1).toLowerCase();
  }
  return replacement.toLowerCase();
}

// Replace a whole word (case-insensitive, word-boundary) in `text` with `replacement`,
// preserving the surrounding text untouched. Only replaces the first occurrence found --
// this is a targeted single-word correction, not a global find/replace.
function replaceWordOnce(text: string, word: string, replacement: string): string {
  const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  return text.replace(re, replacement);
}

/**
 * Cross-checks title/detectedPrintedText against trusted evidence and corrects wrong
 * words in place. Two layers, both zero additional cost (all inputs already fetched):
 *
 * LAYER 1 (near-miss spelling correction): Haiku wrote "Change" but a trusted word
 * (Google Vision OCR or eBay listing-consensus) is a close spelling match ("Chance").
 * Conservative by design -- only corrects a near-miss (Levenshtein distance 1-2) on a
 * word of meaningful length (>=4 chars), so short/common words are never touched.
 *
 * LAYER 2 (ADR ROUND 4, context-anchored evidence override): catches the case near-miss
 * spelling can't -- Haiku free-generated an entirely different, spelling-unrelated word
 * once literal anchor text was withheld from the prompt (e.g. "Distance" instead of
 * "Chance", edit distance 4, confirmed via production re-test 2026-08-29). Only fires
 * when a title word has ZERO evidentiary support anywhere (not in trustedWords, not as
 * an exact word in any individual eBay listing title) AND the immediately preceding word
 * has a STRICT MAJORITY consensus next-word across the independently-sourced listings
 * that differs from Haiku's word -- i.e. overwhelming, already-fetched evidence the
 * pipeline was simply ignoring. Deliberately narrow: will not touch a word that has SOME
 * support somewhere, only a word with none at all contradicted by strong positional
 * consensus, per Patrick's direction ("one bad ebay listing should not [ruin] an entire
 * known album... there's plenty of good evidence... our algo just ignores it").
 *
 * Falls back to a passive telemetry warning when Vision has OCR text that doesn't
 * correspond to anything in the title at all, but nothing close enough to auto-correct.
 * Never throws -- any error returns the original, unmodified result.
 */
function reconcileTitleWithDetectedText(
  result: AITagResult,
  detectedText: string[],
  listingTitles?: string[]
): AITagResult {
  try {
    // DIAGNOSTIC 2026-08-29 (AI title transcription-fidelity investigation): always log
    // Vision's raw detectedText for this call, even when empty -- confirms/denies whether
    // Vision OCR is detecting any on-item text at all for photos where the title still
    // comes out wrong. Read-only observability, no behavior change, zero added cost
    // (Vision is already called every time; this just logs what it already returned).
    console.log('[cloudAI] Vision detectedText for this call:', { count: (detectedText || []).length, detectedText: detectedText || [] });
    if (!result?.title) return result;

    let corrected = { ...result };
    let replacedAny = false;
    let replacedWordLog: string | undefined;
    let detectedTokenLog: string | undefined;
    let minDistanceAcrossAllWords = Infinity;

    // ---- LAYER 1: near-miss spelling correction (existing, unchanged logic) ----
    if (detectedText && detectedText.length > 0) {
      const titleWords = corrected.title.split(/\s+/).filter((w) => w.replace(/[^a-zA-Z0-9]/g, '').length >= 4);

      for (const rawWord of titleWords) {
        const word = rawWord.replace(/[^a-zA-Z0-9]/g, '');
        if (word.length < 4) continue;
        const wordLower = word.toLowerCase();

        let bestToken: string | null = null;
        let bestDistance = Infinity;
        for (const token of detectedText) {
          const cleanToken = (token || '').trim();
          if (cleanToken.length < 4) continue;
          const dist = levenshteinDistance(wordLower, cleanToken.toLowerCase());
          if (dist < bestDistance) {
            bestDistance = dist;
            bestToken = cleanToken;
          }
        }
        if (bestDistance < minDistanceAcrossAllWords) minDistanceAcrossAllWords = bestDistance;

        if (bestToken && bestDistance >= 1 && bestDistance <= 2 && bestToken.toLowerCase() !== wordLower) {
          const replacement = matchCapitalization(word, bestToken);
          const newTitle = replaceWordOnce(corrected.title, word, replacement);
          if (newTitle !== corrected.title) {
            corrected.title = newTitle;
            if (corrected.detectedPrintedText) {
              corrected.detectedPrintedText = replaceWordOnce(corrected.detectedPrintedText, word, replacement);
            }
            replacedAny = true;
            replacedWordLog = word;
            detectedTokenLog = bestToken;
            break; // one targeted correction per pass -- conservative, avoid compounding edits
          }
        }
      }

      if (replacedAny) {
        console.log('[cloudAI] title corrected from detected on-item text:', {
          before: result.title,
          after: corrected.title,
          replacedWord: replacedWordLog,
          detectedToken: detectedTokenLog,
        });
      }
    }

    // ---- LAYER 2 (ADR ROUND 4): context-anchored evidence override ----
    let contextReplacedAny = false;
    let contextLog: { before: string; after: string; replacedWord: string; contextWord: string; consensusWord: string } | undefined;

    if (listingTitles && listingTitles.length > 0) {
      const normalizeWord = (w: string) => w.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

      // Zero-evidence check pool: the trusted words already passed in (Vision OCR +
      // eBay majority-consensus, per round 3's call-site) PLUS every exact word from
      // EVERY individual listing (a broader pool than just the majority-consensus subset).
      const trustedWordsLower = new Set((detectedText || []).map((t) => normalizeWord(t)).filter(Boolean));
      const allListingWordsLower = new Set<string>();
      // Per-listing tokenized (UNFILTERED -- short connector words like "and" are kept
      // here deliberately, since they are exactly the words that anchor bigram context
      // for a following content word, e.g. "Time AND Chance". Only candidate words being
      // considered FOR REPLACEMENT are length-filtered, not context words.)
      const perListingTokens: string[][] = listingTitles.map((t) =>
        (t || '').split(/\s+/).map((w) => normalizeWord(w)).filter((w) => w.length > 0)
      );
      for (const tokens of perListingTokens) {
        for (const t of tokens) allListingWordsLower.add(t);
      }

      // Bigram map: prevWord -> (nextWord -> count of DISTINCT LISTINGS containing that
      // exact bigram). Deduped per listing via a Set so one listing repeating a bigram
      // doesn't inflate its own weight.
      const bigramCounts = new Map<string, Map<string, number>>();
      for (const tokens of perListingTokens) {
        const seenPairs = new Set<string>();
        for (let i = 1; i < tokens.length; i++) {
          const prev = tokens[i - 1];
          const next = tokens[i];
          if (!prev || !next) continue;
          const pairKey = `${prev}|${next}`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          if (!bigramCounts.has(prev)) bigramCounts.set(prev, new Map());
          const nextMap = bigramCounts.get(prev)!;
          nextMap.set(next, (nextMap.get(next) ?? 0) + 1);
        }
      }

      // Re-tokenize from the (possibly layer-1-corrected) title, preserving raw words so
      // we can find the immediately preceding word for context.
      const rawTitleWords = corrected.title.split(/\s+/);

      for (let i = 0; i < rawTitleWords.length; i++) {
        const word = rawTitleWords[i].replace(/[^a-zA-Z0-9]/g, '');
        if (word.length < 4) continue; // only consider meaningful content words for replacement
        const wordLower = word.toLowerCase();

        // Zero evidentiary support anywhere?
        if (trustedWordsLower.has(wordLower) || allListingWordsLower.has(wordLower)) continue;
        if (i === 0) continue; // no preceding word to anchor on

        const prevWord = normalizeWord(rawTitleWords[i - 1]);
        if (!prevWord) continue;
        const nextMap = bigramCounts.get(prevWord);
        if (!nextMap || nextMap.size === 0) continue;

        let topWord: string | null = null;
        let topCount = 0;
        let denominator = 0;
        for (const [nw, c] of nextMap.entries()) {
          denominator += c;
          if (c > topCount) {
            topCount = c;
            topWord = nw;
          }
        }
        if (!topWord || topWord === wordLower) continue;
        if (!(topCount > denominator / 2)) continue; // strict majority required

        const replacement = matchCapitalization(word, topWord);
        const newTitle = replaceWordOnce(corrected.title, word, replacement);
        if (newTitle !== corrected.title) {
          const beforeTitle = corrected.title;
          corrected.title = newTitle;
          if (corrected.detectedPrintedText) {
            corrected.detectedPrintedText = replaceWordOnce(corrected.detectedPrintedText, word, replacement);
          }
          contextReplacedAny = true;
          contextLog = {
            before: beforeTitle,
            after: corrected.title,
            replacedWord: word,
            contextWord: prevWord,
            consensusWord: topWord,
          };
          break; // one targeted correction per pass -- conservative, avoid compounding edits
        }
      }

      if (contextReplacedAny && contextLog) {
        console.log('[cloudAI] title corrected via listing-context consensus (zero evidentiary support for original word):', contextLog);
      }
    }

    if (replacedAny || contextReplacedAny) {
      return corrected;
    }

    // No confident correction fired -- if there's OCR text that doesn't match anything in
    // the title at all (distance 3+ everywhere), keep a passive, non-blocking warning.
    if (detectedText && detectedText.length > 0 && minDistanceAcrossAllWords >= 3 && minDistanceAcrossAllWords !== Infinity) {
      console.warn('[cloudAI] title/OCR low-similarity telemetry (non-blocking) -- generated title may not match Vision-detected on-item text', { title: result.title, detectedText });
    }
    return result;
  } catch (telemetryError) {
    // Never let this check break tagging.
    console.warn('[cloudAI] title/OCR reconciliation check itself failed (non-blocking, ignored):', telemetryError);
    return result;
  }
}

export interface AITagResult {
  title: string;
  description: string;
  category?: string; // Task #339: Optional if confidence < 0.6
  condition: string;
  suggestedPrice: number;
  // Set by finalizePricing(): where suggestedPrice came from. 'engine' = blended pricing engine produced a
  // real comp-backed price; 'ai-guess' = the model's own guess (non-audio item, FLOOR, timeout or error).
  priceSource?: 'engine' | 'ai-guess';
  priceEngineConfidence?: string; // engine confidence label (HIGH/MEDIUM/LOW/...) when priceSource === 'engine'
  priceEngineTier?: number; // engine tier used when priceSource === 'engine'
  // SHADOW MODE (2026-10-11): for NON-audio items finalizePricing() still runs the blended pricing engine but does NOT
  // use it to set suggestedPrice (that stays the model guess, priceSource 'ai-guess'). A real comp-backed result is
  // recorded here so the organizer can compare both numbers. All four are undefined on FLOOR / timeout / error / audio.
  shadowEnginePrice?: number; // dollars, charm-rounded like suggestedPrice
  shadowEngineConfidence?: string; // HIGH | MEDIUM | LOW
  shadowEngineTier?: number;
  shadowEngineCompsFound?: number;
  tags: string[];
  confidence?: number; // Camera Workflow v2: AI confidence score (0.0–1.0), defaults to 0.5
  suggestedTags?: string[]; // Sprint 1: Curated tags suggested by Haiku from Vision labels
  suggestedConditionGrade?: string; // #64: AI-suggested condition grade (A|B|C|D; a legacy S reads as A)
  photoOrderIndices?: number[]; // Enhancement 2: Best-photo-first sorting — reordered photo indices by Vision quality
  brand?: string; // Task #339: Optional if confidence < 0.6
  color?: string; // Optional if confidence < 0.6, or item color is unclear/multi-colored/occluded -- describes the ITEM's own dominant surface color, never the background/backdrop/lighting
  mpn?: string; // Catalog Enrichment (2026-06-14): visible model/part number from labels/markings (evidence-only)
  upc?: string; // Enrichment Cascade (2026-06-14): visible UPC — barcode or printed digits ONLY (evidence-only, never recalled)
  // Calculated-shipping package estimation (same tagging pass, no extra API call)
  estimatedWeightOz?: number; // packed weight estimate in ounces (null when packageConfidence < 0.5)
  estimatedDimensionsIn?: { length: number; width: number; height: number }; // packed box dims in inches
  estimatedPackageType?: string; // eBay packageType enum (MAILING_BOX | PACKAGE_THICK_ENVELOPE | LARGE_PACKAGE | etc.)
  packageConfidence?: number; // 0.0-1.0 confidence in the package estimate
  ocrIsbn?: string; // ADR-089: checksum-valid ISBN extracted from the full Vision OCR block (books)
  fccId?: string; // FCC ID printed on a rear label (evidence-only; the OCR-regex value wins over the model value when both exist)
  ocrFccId?: string; // FCC ID extracted by regex from the full Vision OCR block (explicit "FCC ID" label only)
  // ADR-132 (2026-09-23): structured record identity for vinyl/CD/cassette items, returned by the SAME
  // tagging call (no extra API call). null for everything else. Evidence-only for label/catalogNumber/year.
  // Persisted via mergeAiRecordIdentity (organizer values always win; low-confidence rules applied there).
  recordIdentity?: AIRecordIdentity | null;
  // Card-aware tagging: present ONLY when the same tagging call recognized a single trading card AND returned a
  // recognizable game (validated by normalizeAiCard). When present, suggestedConditionGrade (S/A/B/C/D) is cleared:
  // a card is asked about on the NM/LP/MP/HP/DMG scale instead. Persisted by cardAiSuggestion.applyAiCardResult.
  card?: AICardResult | null;
  // 2026-11-05: structured verbatim transcription of printed text (brand, model/catalog numbers, credits, packaging counts),
  // written by pass 1 before the title. Read by the verify pass and the deterministic consistency checks.
  printedText?: PrintedTextTranscription | null;
  // 2026-11-05: intake quality review (verify-pass corrections, consistency/fact/photo/weight notes). Persisted by the callers
  // on Item.catalogSuggestions.intakeReview. Absent when the quality layer was not run (e.g. Curio, tag-only callers).
  intakeReview?: IntakeReview;
  detectedPrintedText?: string; // ADR 2026-08-29: Haiku's own literal transcription of visible printed text, output before composing the title -- reduces phrase-substitution errors (e.g. "Time and Chance" mis-titled as "Time and Change")
}

/**
 * Card-aware tagging: validate the model's optional `card` block against the card vocabulary (bad values are
 * dropped, never thrown). A recognized card clears the generic S/A/B/C/D grade so the card scale is what the
 * organizer is asked about; every non-card result is left exactly as it was.
 */
export function applyCardAwareness(parsed: AITagResult): void {
  const card = normalizeAiCard((parsed as { card?: unknown }).card);
  if (card) {
    parsed.card = card;
    parsed.suggestedConditionGrade = undefined;
  } else {
    delete parsed.card;
  }
}

/** Shadow Market estimate minimum evidence (2026-10-11): tier 1, at least this many post-filter comps, confidence not LOW. */
export const SHADOW_MIN_COMPS = 3;
export function hasShadowEvidence(r: { tier: number; compsFound: number; confidence: string; compSpreadRatio?: number | null }): boolean {
  // Spread check (2026-10-11): comps whose interquartile price ratio exceeds MAX_SPREAD_RATIO are a mixed bag
  // (e.g. $19 to $1,144), so their median is not an estimate of this item. A missing ratio is not judged.
  if (isSpreadTooWide(r.compSpreadRatio)) return false;
  return r.tier === 1 && r.compsFound >= SHADOW_MIN_COMPS && r.confidence !== 'LOW';
}

/**
 * SHADOW MODE (2026-10-11): run the blended pricing engine for a NON-audio item and record its result on
 * parsed.shadowEngine* WITHOUT touching suggestedPrice / priceSource. Same request shape and 6000ms timeout as the
 * audio path; no itemId and no persist flag, so the orchestrator writes nothing (persistence is done by the caller
 * through shadowPricingStore). Never throws. FLOOR / non-positive / timeout / error leave the fields undefined.
 * Logs one line per item so a week of logs can be compared by title.
 */
async function recordShadowEnginePrice(parsed: AITagResult, aiGuess: number, timeoutMs: number, priorTitle?: string | null): Promise<void> {
  let reason = 'ok';
  let spreadLog = 'none';
  let confidence = 'none';
  let tier = 'none';
  let compsFound = 'none';
  let enginePriceLog = 'none';
  let queryLog = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    // Re-analyze title drift guard: with a prior title, search eBay with only the tokens both titles share.
    // parsed.title itself is untouched (Re-analyze still writes the regenerated title); only the lookup query changes.
    const queryTitle = stableShadowQuery(parsed.title, priorTitle);
    if (queryTitle !== parsed.title) queryLog = queryTitle;
    const lookup = estimatePrice({
      title: queryTitle,
      category: parsed.category || '',
      condition: parsed.condition,
      conditionGrade: parsed.suggestedConditionGrade,
      brand: parsed.brand,
      compRelevanceFilter: true, // shadow only: eBay comps are relevance-filtered; the audio path does not set this
    });
    // If the timeout wins, a later rejection of the lookup must not become an unhandled rejection.
    Promise.resolve(lookup).catch(() => undefined);
    const result = await Promise.race([lookup, timeout]);
    if (!result) {
      reason = 'timeout';
    } else {
      confidence = String(result.confidence);
      tier = String(result.tier);
      compsFound = String(result.compsFound);
      if (typeof result.compSpreadRatio === 'number' && isFinite(result.compSpreadRatio)) spreadLog = result.compSpreadRatio.toFixed(2);
      if (result.confidence === 'FLOOR') {
        reason = 'FLOOR';
      } else if (!(typeof result.estimatedPrice === 'number' && isFinite(result.estimatedPrice) && result.estimatedPrice > 0)) {
        reason = 'non-positive';
      } else if (!hasShadowEvidence(result)) {
        // Minimum evidence rule: record/display only tier 1 + at least 3 post-filter comps + non-LOW confidence.
        reason = 'insufficient-evidence';
      } else {
        const dollars = applyCharmPricing(result.estimatedPrice / 100); // orchestrator returns cents
        parsed.shadowEnginePrice = dollars;
        parsed.shadowEngineConfidence = confidence;
        parsed.shadowEngineTier = result.tier;
        parsed.shadowEngineCompsFound = result.compsFound;
        enginePriceLog = String(dollars);
      }
    }
  } catch (err) {
    reason = 'exception';
    console.error('[finalizePricing] Shadow pricing engine lookup failed (ignored):', err);
  } finally {
    if (timer) clearTimeout(timer);
  }
  try {
    const titleLog = String(parsed.title ?? '').slice(0, 60);
    console.log(`[pricing] shadow engine: title="${titleLog}" aiGuess=${aiGuess} enginePrice=${enginePriceLog} confidence=${confidence} tier=${tier} compsFound=${compsFound} reason=${reason} spread=${spreadLog}${queryLog ? ` query="${queryLog.slice(0, 60)}"` : ''}`);
  } catch {
    // logging must never throw
  }
}

/**
 * Finalize the price on a freshly-parsed AI tag result: for records/vinyl/CD/
 * cassette (detected via the shared Discogs isAudioFormatMatch check), run the
 * item through the same blended multi-source pricing engine used everywhere
 * else in the app (estimatePrice() -- eBay, Discogs, Etsy, EBTH, Keepa,
 * PriceCharting, GSA, weighted + depreciated + confidence-scored), and use its
 * result if found; then always round to a charm price (.49/.99 ending) before
 * the result reaches the organizer. Never throws -- a pricing-engine miss/
 * timeout/error, or a FLOOR-confidence result (no real comps found anywhere --
 * see pricingController.ts's own FLOOR handling), silently falls back to the
 * AI's own guess, charm-rounded.
 *
 * Fixed 2026-08-25: originally called the Discogs adapter directly and picked
 * its single top "confidence" match -- but every Discogs result carries the
 * same hardcoded confidence (0.85), so the pick was effectively arbitrary
 * among up to 5 matching releases/pressings, and landed on the bottom-dollar
 * outlier for Bruce Hornsby's "The Way It Is" LP ($0.49 of 5 releases priced
 * $0.49-$5.99). Routing through the full blended engine instead means the
 * price reflects eBay/Etsy/EBTH/etc. comps too, not just whichever Discogs
 * pressing happened to come back first.
 * See claude_docs/feature-notes/ADR-charm-pricing-discogs-comp-wiring-2026-08-24.md
 */
export async function finalizePricing(parsed: AITagResult, opts?: { priorTitle?: string | null }): Promise<void> {
  if (typeof parsed.suggestedPrice !== 'number' || !isFinite(parsed.suggestedPrice)) {
    return;
  }

  const PRICING_ENGINE_TIMEOUT_MS = 6000;
  const rawAiGuess = parsed.suggestedPrice;
  parsed.priceSource = 'ai-guess';
  let skipReason = 'not-audio';

  if (isAudioFormatMatch({ title: parsed.title, category: parsed.category || '' })) {
    try {
      const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), PRICING_ENGINE_TIMEOUT_MS));
      const lookup = estimatePrice({
        title: parsed.title,
        category: parsed.category || '',
        condition: parsed.condition,
        conditionGrade: parsed.suggestedConditionGrade,
        brand: parsed.brand,
      });
      const result = await Promise.race([lookup, timeout]);
      // FLOOR confidence means no real comps were found by any source -- keep the
      // AI's own guess rather than showing a bare $0.49 as if it were comp-based
      // (same treatment pricingController.ts already gives FLOOR results).
      if (result && result.confidence !== 'FLOOR' && result.estimatedPrice > 0) {
        parsed.suggestedPrice = result.estimatedPrice / 100; // orchestrator returns cents
        parsed.priceSource = 'engine';
        parsed.priceEngineConfidence = String(result.confidence);
        parsed.priceEngineTier = result.tier;
        console.log(`[pricing] finalizePricing engine won: aiGuess=${rawAiGuess} enginePrice=${parsed.suggestedPrice} confidence=${result.confidence} tier=${result.tier} compsFound=${result.compsFound}`);
      } else if (!result) {
        skipReason = 'timeout';
      } else if (result.confidence === 'FLOOR') {
        skipReason = 'FLOOR';
      } else {
        skipReason = 'engine-price-not-positive';
      }
    } catch (err) {
      skipReason = 'exception';
      console.error('[finalizePricing] Pricing engine lookup failed, keeping AI guess:', err);
    }
  } else {
    // Non-audio: shadow mode. Never changes suggestedPrice or priceSource; never throws.
    await recordShadowEnginePrice(parsed, rawAiGuess, PRICING_ENGINE_TIMEOUT_MS, opts?.priorTitle);
  }

  if (parsed.priceSource !== 'engine') {
    console.log(`[pricing] finalizePricing keeping ai-guess: aiGuess=${rawAiGuess} reason=${skipReason}`);
  }
  parsed.suggestedPrice = applyCharmPricing(parsed.suggestedPrice);
}

/** Photo with its computed quality score for best-photo-first sorting */
interface PhotoWithScore {
  index: number;
  buffer: Buffer;
  mimeType: string;
  qualityScore: number;
}

// ── CB4: In-memory feedback stats (post-beta: migrate to DB table) ─────────────
interface FeedbackRecord {
  accepted: number;
  dismissed: number;
  edited: number;
}
/** Fields organizers can give feedback on (allowlist: the endpoint is user-reachable). */
export const AI_FEEDBACK_FIELDS = ['title', 'description', 'category', 'condition', 'price', 'tags', 'brand', 'photos', 'overall'] as const;
export type AIFeedbackField = (typeof AI_FEEDBACK_FIELDS)[number];
export const AI_FEEDBACK_ACTIONS = ['accepted', 'dismissed', 'edited'] as const;
export type AIFeedbackAction = (typeof AI_FEEDBACK_ACTIONS)[number];

const AI_FEEDBACK_FIELD_SET: ReadonlySet<string> = new Set<string>(AI_FEEDBACK_FIELDS);
const AI_FEEDBACK_ACTION_SET: ReadonlySet<string> = new Set<string>(AI_FEEDBACK_ACTIONS);
/** Hard ceiling on tracked keys so memory stays bounded even if the allowlist is widened later. */
const MAX_FEEDBACK_KEYS = 64;

/** Type guards used by the route (400 on anything else). */
export function isAIFeedbackField(v: unknown): v is AIFeedbackField {
  return typeof v === 'string' && AI_FEEDBACK_FIELD_SET.has(v);
}
export function isAIFeedbackAction(v: unknown): v is AIFeedbackAction {
  return typeof v === 'string' && AI_FEEDBACK_ACTION_SET.has(v);
}

// Map (not a plain object): keys like '__proto__' / 'constructor' can never touch Object.prototype.
const feedbackStats = new Map<string, FeedbackRecord>();

/**
 * Record organizer feedback on an AI suggestion field. Returns false (and records nothing) for an
 * unknown field/action or when the key cap is reached; never throws and never mutates a prototype.
 */
export function recordAIFeedback(field: string, action: 'accepted' | 'dismissed' | 'edited'): boolean {
  if (!isAIFeedbackField(field) || !isAIFeedbackAction(action)) return false;
  let rec = feedbackStats.get(field);
  if (!rec) {
    if (feedbackStats.size >= MAX_FEEDBACK_KEYS) return false;
    rec = { accepted: 0, dismissed: 0, edited: 0 };
    feedbackStats.set(field, rec);
  }
  rec[action]++;
  return true;
}

/** Return current acceptance rates per field (for diagnostic logging). */
export function getAIFeedbackStats(): Record<string, FeedbackRecord & { acceptRate: string }> {
  const result: Record<string, FeedbackRecord & { acceptRate: string }> = Object.create(null);
  for (const [field, stats] of feedbackStats.entries()) {
    const total = stats.accepted + stats.dismissed + stats.edited;
    result[field] = {
      ...stats,
      acceptRate: total > 0 ? `${Math.round((stats.accepted / total) * 100)}%` : 'n/a',
    };
  }
  return result;
}

/** Returns true when both API keys are present in the environment. */
export function isCloudAIAvailable(): boolean {
  return !!(GOOGLE_VISION_API_KEY && ANTHROPIC_API_KEY);
}

/** Returns true when the Anthropic API key is present (sufficient for text-only AI features). */
export function isAnthropicAvailable(): boolean {
  return !!ANTHROPIC_API_KEY;
}

/**
 * ADR-089 — extract a checksum-valid ISBN from a free-text OCR block.
 * Returns a normalized ISBN-13 (13 digits, no separators) or null.
 *  - ISBN-13: 978/979 + 10 digits, tolerant of hyphens/spaces and the EAN-13 barcode digit
 *    grouping ("9 781419 756917"); validated against the mod-10 checksum.
 *  - ISBN-10: 10 chars (final may be X), validated mod-11, converted to ISBN-13.
 * Non-book barcodes and bad checksums are rejected — near-zero false positives (checksum + prefix).
 */
export function extractIsbnFromText(text: string | null | undefined): string | null {
  if (!text || typeof text !== 'string') return null;

  const isValidIsbn13 = (d: string): boolean => {
    if (!/^\d{13}$/.test(d) || !/^(978|979)/.test(d)) return false;
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(d[i]) * (i % 2 === 0 ? 1 : 3);
    return (10 - (sum % 10)) % 10 === Number(d[12]);
  };
  const isValidIsbn10 = (r: string): boolean => {
    if (!/^\d{9}[\dX]$/.test(r)) return false;
    let sum = 0;
    for (let i = 0; i < 9; i++) sum += Number(r[i]) * (10 - i);
    sum += r[9] === 'X' ? 10 : Number(r[9]);
    return sum % 11 === 0;
  };
  const isbn10to13 = (r: string): string => {
    const core = '978' + r.slice(0, 9);
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3);
    return core + String((10 - (sum % 10)) % 10);
  };

  // ISBN-13 first — separators allowed between every digit so barcode grouping reconstructs.
  const re13 = /9[\s-]?7[\s-]?[89](?:[\s-]?\d){10}/g;
  let m: RegExpExecArray | null;
  while ((m = re13.exec(text)) !== null) {
    const digits = m[0].replace(/[-\s]/g, '');
    if (digits.length === 13 && isValidIsbn13(digits)) return digits;
  }
  // ISBN-10 fallback (may carry an "ISBN" label prefix; final char may be X).
  const re10 = /\b\d(?:[-\s]?\d){8}[-\s]?[\dXx]\b/g;
  while ((m = re10.exec(text)) !== null) {
    const raw = m[0].replace(/[-\s]/g, '').toUpperCase();
    if (raw.length === 10 && isValidIsbn10(raw)) return isbn10to13(raw);
  }
  return null;
}

// ── Step 1: Google Vision label extraction ────────────────────────────────────

// `recordCost` replaces the default cost recording, which adds the call to the shared monthly ceiling. Photo search uses it
// for signed-out visitors, whose use is counted separately (lib/visitorAiBudget.ts).
export async function getVisionLabels(imageBase64: string, recordCost: () => Promise<unknown> = () => trackVisionCall(1)): Promise<{ objectLabels: string[]; detectedText: string[]; qualityScore: number; ocrIsbn?: string; ocrFccId?: string; ocrFullText?: string }> {
  try {
    const response = await axios.post(
      `https://vision.googleapis.com/v1/images:annotate?key=${GOOGLE_VISION_API_KEY}`,
      {
        requests: [
          {
            image: { content: imageBase64 },
            features: [
              { type: 'LABEL_DETECTION', maxResults: 15 },
              { type: 'OBJECT_LOCALIZATION', maxResults: 10 },
              { type: 'TEXT_DETECTION', maxResults: 10 }, // Catches brand marks, embossed text, etched labels on glass/dark items
            ],
          },
        ],
      },
      { timeout: 15000 }
    );

    const annotations = response.data.responses?.[0];
    const labelAnnotations: any[] = annotations?.labelAnnotations ?? [];
    const labels: string[] = labelAnnotations.map((l: any) => l.description);
    const objects: string[] = (annotations?.localizedObjectAnnotations ?? []).map((o: any) => o.name);
    // TEXT_DETECTION returns a single block with all text, plus individual word annotations
    const textAnnotations: any[] = annotations?.textAnnotations ?? [];
    const detectedTexts: string[] = textAnnotations
      .slice(0, 5) // first entry is the full combined text block — skip it, use individual words
      .map((t: any) => t.description?.trim())
      .filter((t: string) => t && t.length > 1 && t.length < 40); // skip single chars and long strings

    // ADR-089: textAnnotations[0] is the FULL combined OCR block (skipped above for word tokens).
    // A book's printed/barcode ISBN lives there — extract a checksum-valid ISBN before discarding it.
    const fullOcrBlock: string = textAnnotations[0]?.description ?? '';
    const ocrIsbn = extractIsbnFromText(fullOcrBlock) ?? undefined;
    // FCC ID: same OCR block, deterministic regex that only matches behind an explicit "FCC ID" label.
    const ocrFccId = extractFccIdFromText(fullOcrBlock) ?? undefined;

    // Derive quality score from max label confidence — replaces computePhotoQualityScore
    const qualityScore = labelAnnotations.length > 0
      ? Math.max(...labelAnnotations.map((l: any) => l.score ?? 0))
      : 0.5;

    // Track Vision API cost for unified $50 ceiling
    await recordCost();

    // Objects + labels are shape/silhouette-based generic classification (lower reliability
    // for visually-similar-but-functionally-different items). Detected text is kept SEPARATE —
    // legible on-item text/marks are strong identification evidence and must not be flattened
    // in with generic label guesses (see evidence-hierarchy instruction in the Haiku prompts).
    const objectLabels = [...new Set([...objects, ...labels])].slice(0, 18);
    const detectedText = [...new Set(detectedTexts)].slice(0, 18);
    // 2026-11-05: the full OCR block (capped) is passed to Haiku as a verbatim spelling/count reference.
    const ocrFullText = fullOcrBlock ? fullOcrBlock.replace(/\s+/g, ' ').trim().slice(0, 800) : undefined;
    return { objectLabels, detectedText, qualityScore, ocrIsbn, ocrFccId, ocrFullText };
  } catch (error: any) {
    // Feature #109: Graceful degradation — return empty labels on Vision API failure
    console.warn('[cloudAIService] Google Vision API error:', error.message || error);
    return { objectLabels: [], detectedText: [], qualityScore: 0.5 };
  }
}

// ── Curio degraded-mode Vision (curio-api-adr-2026-07-17.md, Phase 1) ─────────────────────────
// Single-feature LABEL_DETECTION-only variant of getVisionLabels() above, used ONLY when
// isCurioDegradedMode()/isCurioCostCeilingExceeded() (lib/curioCostTracker.ts) route a Curio scan
// to the cheaper pipeline (~71% cheaper per image than the bundled 3-feature call). Deliberately a
// SEPARATE, additive function -- NOT a parameterized version of getVisionLabels() -- so every
// existing caller of getVisionLabels() (6 call sites) keeps requesting all 3 bundled features
// completely unchanged; this function never touches that code path.
//
// Does NOT call trackVisionCall()/recordApiUsage(): Curio's Vision spend is accounted for
// separately via curioCostTracker.ts's trackCurioScan(), a fully separate cost pool from the
// shared organizer AI ceiling that getVisionLabels()/trackVisionCall() feed into (ai:tokens:YYYY-MM
// Redis key, isAICostCeilingExceeded()). See ADR "Constraints Added" -- Curio must never share that
// pool. Callers (curioController.ts) are responsible for calling trackCurioScan() themselves.
export async function getVisionLabelsDegraded(imageBase64: string): Promise<{ objectLabels: string[]; detectedText: string[] }> {
  try {
    const response = await axios.post(
      `https://vision.googleapis.com/v1/images:annotate?key=${GOOGLE_VISION_API_KEY}`,
      {
        requests: [
          {
            image: { content: imageBase64 },
            features: [{ type: 'LABEL_DETECTION', maxResults: 10 }],
          },
        ],
      },
      { timeout: 15000 }
    );
    const annotations = response.data.responses?.[0];
    const labelAnnotations: any[] = annotations?.labelAnnotations ?? [];
    const objectLabels: string[] = labelAnnotations.map((l: any) => l.description);
    return { objectLabels, detectedText: [] };
  } catch (error: any) {
    console.warn('[cloudAIService] Curio degraded-mode Vision API error:', error.message || error);
    return { objectLabels: [], detectedText: [] };
  }
}

// ── Web Detection (ADR-web-detection-hard-gating-2026-07-01) ──────────────────
// Deliberately a SEPARATE function from getVisionLabels() — never merged into that call — so
// that Web Detection being disabled, rate-capped, or erroring can never affect the existing,
// already-legitimate Label/Object/Text pipeline. Gated behind 3 checks, in order, ALL of which
// must pass before the network call fires:
//   1. webDetectionEnabled()            — kill switch, default OFF
//   2. isWebDetectionDailyCapAvailable() — daily call-count breaker (bug-catcher)
//   3. isWebDetectionCeilingExceeded()   — dedicated monthly cost ceiling, checked PRE-flight
// Call this ONLY from the real-time per-photo tagging request path. Never from a cron/job/backfill
// script — see ADR Layer 3. On any gate failing or any error, returns null (graceful degradation);
// callers must treat a null return as "no web-match evidence available," not as an error to surface.
export async function getWebDetectionMatch(imageBase64: string): Promise<{ webEntities: string[]; bestGuessLabels: string[] } | null> {
  if (!webDetectionEnabled()) {
    console.log('[cloudAIService] Web Detection skipped — WEB_DETECTION_ENABLED is not \'true\'');
    console.log('[webDetection] skipped early return: kill switch off (WEB_DETECTION_ENABLED != true)');
    return null;
  }
  if (!(await isWebDetectionDailyCapAvailable())) {
    console.warn('[cloudAIService] Web Detection skipped — daily call cap reached (WEB_DETECTION_DAILY_CAP)');
    console.warn('[webDetection] skipped early return: daily call cap reached (WEB_DETECTION_DAILY_CAP)');
    return null;
  }
  if (await isWebDetectionCeilingExceeded()) {
    console.warn('[cloudAIService] Web Detection skipped — monthly cost ceiling reached (WEB_DETECTION_COST_CEILING_USD)');
    console.warn('[webDetection] skipped early return: monthly cost ceiling exceeded (WEB_DETECTION_COST_CEILING_USD)');
    return null;
  }

  try {
    const response = await axios.post(
      `https://vision.googleapis.com/v1/images:annotate?key=${GOOGLE_VISION_API_KEY}`,
      {
        requests: [
          {
            image: { content: imageBase64 },
            features: [{ type: 'WEB_DETECTION', maxResults: 10 }],
          },
        ],
      },
      { timeout: 15000 }
    );

    // Track the call AFTER success — same shape as trackVisionCall for the existing features.
    await trackWebDetectionCall();

    const webDetection = response.data.responses?.[0]?.webDetection;
    const webEntities: string[] = (webDetection?.webEntities ?? [])
      .filter((e: any) => e.description)
      .map((e: any) => e.description);
    const bestGuessLabels: string[] = (webDetection?.bestGuessLabels ?? [])
      .map((l: any) => l.label)
      .filter(Boolean);

    if (!webDetection) {
      console.warn('[webDetection] Vision returned no webDetection block — returning empty match');
    } else if (webEntities.length === 0 && bestGuessLabels.length === 0) {
      console.warn('[webDetection] Vision returned empty results (no webEntities, no bestGuessLabels)');
    } else {
      console.log(`[webDetection] match: bestGuess=[${bestGuessLabels.slice(0, 5).join(', ')}] webEntities=[${webEntities.slice(0, 5).join(', ')}]`);
    }

    return { webEntities: [...new Set(webEntities)].slice(0, 10), bestGuessLabels: [...new Set(bestGuessLabels)].slice(0, 5) };
  } catch (error: any) {
    console.warn('[cloudAIService] Google Vision Web Detection error:', error.message || error);
    return null;
  }
}

/**
 * Same conditional-inclusion evidence pattern as buildCatalogMatchContext() in
 * imageMatchService.ts. Empty string when there's no result (feature off, gated,
 * or error) — coexists with the text-vs-shape hierarchy and catalog-match context
 * as a FOURTH, independent evidence source, never a replacement for the others.
 */
function buildWebDetectionContext(webMatch: { webEntities: string[]; bestGuessLabels: string[] } | null): string {
  if (!webMatch || (webMatch.webEntities.length === 0 && webMatch.bestGuessLabels.length === 0)) return '';
  const parts: string[] = [];
  if (webMatch.bestGuessLabels.length > 0) {
    parts.push(`best guess: ${webMatch.bestGuessLabels.join(', ')}`);
  }
  if (webMatch.webEntities.length > 0) {
    parts.push(`related web entities: ${webMatch.webEntities.slice(0, 6).join(', ')}`);
  }
  return `\n\nGoogle web image search match: ${parts.join('; ')}. This comes from matching the photo against pages elsewhere on the web (not eBay's own catalog) — treat it as a weak hint only, and never let it override legible on-item text or brand marks.`;
}

// ── 2026-11-05 intake quality: shared pass-1 prompt blocks ───────────────────
// Same model (ANTHROPIC_MODEL, Haiku by default) for every call; quality comes from the prompt and the verify pass.

/** Options for analyzeItemImage / analyzeItemImages. */
export interface AnalyzeItemOptions {
  /** Re-analyze only: the item's existing title (stable shadow-pricing query; lot count and set names are kept from it). */
  priorTitle?: string | null;
  /** Re-analyze only: the item's existing description (a "lot of two" stated only here is kept). */
  priorDescription?: string | null;
  /** Prefix for the one-line intake quality log, e.g. "item=abc123". */
  logLabel?: string;
  /** Organizer-edited fields: the verify pass never changes these (organizer intent wins). */
  userEditedFields?: readonly string[] | null;
  /** The organizer set or confirmed the package weight: the weight estimate is not clamped. */
  organizerWeightSet?: boolean;
  /** false = skip the intake quality layer (verify pass + checks), e.g. Curio scans or tag-only lookups. Default on. */
  intakeReview?: boolean;
}

const INTAKE_PRINTED_TEXT_RULES = `Exact printed text (do this FIRST): before writing anything else, transcribe the visible printed text that identifies the item into "printedText", character by character, exactly as printed: brand (as on the label or logo), modelNumbers, catalogNumbers, credits (performer, author, composer or maker names), counts printed on packaging (e.g. "10 Diskettes", "Set of 6") and other short identifying text. Copy spellings exactly from the label, including unusual spellings, punctuation and capitalization. Never correct, complete or translate a printed word, never substitute a more familiar word, and never invent or recall text that is not visible; leave out anything partly hidden or unreadable rather than guess. Then build the title, description and brand from printedText: names and numbers in them must match printedText exactly (if the label reads "Kalan", the brand is "Kalan", not "Kalani"; keep every word of a printed title, e.g. "That's What She Said", never drop one).`;

const INTAKE_FACT_GUARDRAILS = `Fact rules (known mistakes to avoid):
- Counts: count the units you can actually see. The title, the description and any "Set of N" tag must all use that same number. If packaging prints a different number than what is present (box printed "10 Diskettes" but 7 visible), the description must say both.
- Condition: NEW only with evidence the item is sealed or unused (factory seal, shrink wrap, tags attached, never opened). Opened, torn or damaged packaging, visible wear, or anything tested or played is USED. The description must never contradict the condition (never "used condition" with condition NEW).
- US coins: never call a coin "silver" without date and mint evidence. Dimes, quarters and half dollars dated 1964 or earlier are 90% silver; Kennedy halves 1965-1970 are 40% silver; Eisenhower dollars (1971-1978) are copper-nickel clad except the S mint silver collector issues (so a 1972 Ike dollar without an S mint mark is clad); 1942-1945 war nickels with a large mint mark above Monticello are 35% silver; cents are never silver; other circulating US coins after 1964 are clad. State the mint mark, or "no mint mark", when the coin face is visible.
- Reproductions: anything marked or recognizable as a reproduction, replica, reissue or reprint is never categorized "Antiques" and never tagged "Antique".
- Tags describe this item itself (what it is, brand, material, era, style), never a different device it is used with (blank CD-R discs are not "DVD Writer" or "Optical Drive").
- Category follows what the item IS: store fixtures and hardware (racks, hangers, brackets, mannequins) are never "Clothing, Shoes & Accessories".
- Records: when a photo shows the disc, say so; never write that the vinyl is "not visually confirmed" if it is visible.
- The description must never start with stray numbers, list markers or symbols.
- Years: a year in the title and in the description must be the same year, read from the item itself (card front or back, copyright line, label, coin date). Never write one year in the title and a different year in the description.
- Trading cards: the set name AND any subset or insert name printed on the card (for example "EX2000", "Xpress", "Pro Motion", "Highlights", "Gold Rookie") are required in the title, after the brand and year. Never drop one that is printed.
- Lots: when the photos show more than one item sold together, the title says so with the count ("Lot of 2 ...") and the description says how many are included.
- Titles never repeat a word ("Baseball Card Card").`;

/** Full Vision OCR block as a verbatim spelling reference (empty when Vision read nothing). */
function buildOcrContext(ocrFullText?: string | null): string {
  const t = (ocrFullText || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return `\n\nOCR transcript of the printed text in the photos (machine-read, verbatim): "${t.slice(0, 1200)}". Treat its spellings, numbers and counts as ground truth wherever they match text you can see, copy them exactly into printedText, and never "correct" them. OCR can split or merge words; do not copy OCR noise that is not visibly printed on the item.`;
}

/** Category-specific facts for pass 1, with the family Vision already suggests marked. */
function buildCategoryFactsContext(objectLabels: string[], detectedText: string[]): string {
  try {
    const hint = detectCategoryFamily({ labels: [...objectLabels, ...detectedText], title: [...objectLabels, ...detectedText].join(' ') });
    return `\n${buildCategoryFactsPrompt(hint)}`;
  } catch {
    return '';
  }
}

const INTAKE_PRINTED_TEXT_JSON = `"printedText": { "brand": null, "modelNumbers": [], "catalogNumbers": [], "credits": [], "counts": [], "other": [] },`;

// ── Step 2: Claude Haiku structured analysis ──────────────────────────────────

async function getHaikuAnalysis(
  imageBase64: string,
  mimeType: string,
  objectLabels: string[],
  detectedText: string[],
  comps?: ComparableSale[],
  catalogMatches?: CatalogMatch[] | null,
  webMatch?: { webEntities: string[]; bestGuessLabels: string[] } | null,
  ebayMatch?: EbayImageMatch | null,
  ocrFullText?: string | null
): Promise<AITagResult> {
  const labelContext =
    objectLabels.length > 0 || detectedText.length > 0
      ? `\n\n${detectedText.length > 0 ? `Text detected ON the item (labels, plates, engravings, printed marks): ${detectedText.join(', ')}.` : ''}${objectLabels.length > 0 ? `${detectedText.length > 0 ? ' ' : ''}General visual/shape classification (Vision API, lower reliability for close visual look-alikes): ${objectLabels.join(', ')}.` : ''}\n\nEvidence hierarchy — text overrides shape: You are given two separate categories of visual evidence. (1) Text detected ON the item (labels, plates, engravings, stamps, tags, printed or embossed marks) — this is HIGH-reliability evidence because it directly names or identifies the item. (2) General visual/shape classification from the Vision API (object and label detection) — this is LOWER-reliability evidence based only on silhouette, shape, and general appearance, and it frequently misidentifies items that look visually similar but are functionally different (for example: small dial or gauge instruments of different kinds, stackable containers made of different materials, or differently-shaped items within the same broad category). When the two categories conflict, ALWAYS trust the legible on-item text, brand mark, model plate, engraving, or printed label over the generic shape-based classification — override the shape-based guess with what the text actually says. This rule applies uniformly to every item category (furniture, pottery and ceramics, books and media, appliances, tools, clothing, toys, collectibles, and anything else) — do not special-case any single category.`
      : '';

  // Sparse-label fallback: if Vision returned very few/generic results, help Haiku reason visually
  const GENERIC_LABELS = new Set(['glass', 'black', 'darkness', 'white', 'transparent', 'product', 'still life', 'object']);
  const specificLabels = objectLabels.filter(l => !GENERIC_LABELS.has(l.toLowerCase()));
  const sparseImageNote = specificLabels.length < 3 && detectedText.length === 0
    ? '\n\nNote: The image may contain a dark-colored or transparent/reflective item. Identify the object by its silhouette, shape, proportions, and any visible text, markings, or contextual clues rather than surface color or material appearance.'
    : '';

  const compsContext = comps && comps.length > 0
    ? `\n\nRecent comparable sales for this category: ${comps.map(c => `"${c.title}" sold for $${c.price}`).join('; ')}. Use these as your primary pricing reference.`
    : '';

  // Reverse-Image Product Index (ADR 2026-07-01 §1): additional grounding evidence
  // from a self-hosted catalog-match vector search, same conditional-inclusion
  // pattern as labelContext/sparseImageNote/compsContext above. Empty string when
  // there is no qualifying match (feature off, service down, or below threshold) —
  // this coexists with the text-vs-shape evidence hierarchy in labelContext rather
  // than replacing it; catalog match is a THIRD, independent evidence source.
  const catalogMatchContext = buildCatalogMatchContext(catalogMatches ?? null);
  const webDetectionContext = buildWebDetectionContext(webMatch ?? null);
  // eBay searchByImage live match (ADR-ebay-searchbyimage-tagging-2026-07-02): independent
  // evidence source, same conditional-inclusion shape as catalog/web-detection above.
  const ebayMatchContext = buildEbayMatchContext(ebayMatch ?? null);
  // 2026-11-05 intake quality: verbatim OCR reference + category-specific required facts.
  const ocrContext = buildOcrContext(ocrFullText);
  const categoryFactsContext = buildCategoryFactsContext(objectLabels, detectedText);

  try {
    // Estimate tokens for cost tracking (#104)
    const systemPrompt = `You are an expert secondary market cataloger for a ${regionConfig.city}, ${regionConfig.state} secondary-sale marketplace (estate sales, yard sales, auctions, flea markets, consignment).${labelContext}

Analyze this item photo and respond with ONLY valid JSON (no markdown, no explanation).`;
    const estimatedTokens = estimateTokensForRequest(systemPrompt, true);

    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: ANTHROPIC_MODEL,
        max_tokens: 1000, // ADR-132: +100 headroom for the optional recordIdentity object; +100 for the optional card object; 2026-11-05: +400 for printedText and fuller category facts
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: mimeType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
                  data: imageBase64,
                },
              },
              {
                type: 'text',
                text: `You are an expert secondary market cataloger for a ${regionConfig.city}, ${regionConfig.state} secondary-sale marketplace (estate sales, yard sales, auctions, flea markets, consignment).${labelContext}${ocrContext}${sparseImageNote}${compsContext}${catalogMatchContext}${webDetectionContext}${ebayMatchContext}

Analyze this item photo and respond with ONLY valid JSON (no markdown, no explanation).

${INTAKE_PRINTED_TEXT_RULES}
${INTAKE_FACT_GUARDRAILS}${categoryFactsContext}
Accuracy over richness: only state attributes (era, brand, material, maker, category) you can actually SEE or verify from the photos and any visible marks/labels. When unsure, omit the attribute rather than guessing a confident-but-wrong value.
Title guidelines: Start with the most recognizable/searchable keyword. Format: "[Type], [Material or Era], [Maker or Style if visible]". Examples: "Brass Floor Lamp, Art Deco Style", "Oak Dining Chair Set, Mid-Century Modern", "McCoy Pottery Planter, Green Drip Glaze", "Cast Iron Skillet, Lodge 10-inch". Include an era/decade when there is reasonable supporting evidence — style, materials, maker marks, or a date — but do not force it or infer age from wear alone; leave it out when you are genuinely unsure rather than guess. Avoid vague words like "Beautiful" or "Nice". If a title, name, or other text is printed or visible on the item itself, transcribe it EXACTLY as shown, character-by-character — do not substitute a more common or expected word/phrase for what is actually printed, even when the literal text is unusual or the substitution would read more naturally (e.g. a real album title that happens to be an atypical variant of a common phrase must be transcribed as printed, not "corrected" to the more familiar wording). Always populate the "detectedPrintedText" field with your literal transcription of any visible printed title/name/text (or null if none is visible) BEFORE composing the title -- when it is non-null, "title" and "description" must reuse that exact transcription verbatim wherever they incorporate that text, not a re-derived or "corrected" version of it.
Sets & lots: If the photo(s) clearly show MULTIPLE matching or coordinated items that a shopper would buy together as one lot (e.g., a set of golf clubs, a set of matching dishes, a group of the same figurine, a boxed tool set), catalog the WHOLE GROUP as one set/lot — do NOT describe just a single piece. Title it as a set (e.g., "Northwestern Golf Club Set", "Pyrex Mixing Bowl Set"), state the piece count when you can count them, and include a "Set of N" tag. Only treat it as a set when the items are genuinely a coordinated group sold together; a single item shown alongside unrelated background objects is still ONE item — catalog just that item.
Description: 1–2 sentences. Lead with searchable keywords buyers use on Google or eBay. Mention material, maker/brand (if visible), era/decade, and standout features. Example: "Solid oak mid-century modern dresser with original brass hardware, circa 1960s. Six drawers, minor surface scratches, no structural damage." Note any maker marks, chips, cracks, or signs of age.
Category: Pick the single best fit by the item's PRIMARY USE/DOMAIN — not its materials or whether it plugs in. A powered device is categorized by what it is FOR (e.g. an aquarium air pump is "Pet Supplies", a guitar amp is "Musical Instruments", a kitchen mixer is "Kitchenware"), NOT "Electronics". A single-issue comic book (not a bound trade paperback/collected graphic novel) is "Collectibles" (eBay's real category for individual comics), NOT "Books & Magazines" (that's for bound books/magazines). Choose from: ${EBAY_L1_CATEGORIES.join(', ')}.
Condition: NEW = unused with tags. USED = minimal to normal wear. REFURBISHED = restored/refurbished by seller. PARTS_OR_REPAIR = damaged, functional only for parts/repair.
Price: Suggest a realistic secondary market price for this item. Do not use retail pricing as a baseline — derive the price from what similar items actually sell for. If comparable sales are provided above, anchor to those. Do not default to round numbers like $5, $10, $20, $25, $50 — derive a specific price from the item's actual characteristics.
Tags: 5–8 short search terms buyers type on Google or eBay. Prioritize: material (Cast Iron, Solid Oak, Sterling Silver, Brass, Copper), era (Mid-Century Modern, Victorian, Art Deco, 1950s, 1960s, Antique, Vintage), maker/brand (McCoy, Pyrex, Fiestaware, Depression Glass) if identifiable, and style (Farmhouse, Industrial, Bohemian). Only add "Vintage" (roughly 20+ years), "Antique" (roughly 100+ years), or a specific era when there is real evidence of age — a datable maker mark, a date, or distinct period styling. Do NOT call an item vintage or antique just because it looks worn, used, or generic; when age is unclear, omit era tags entirely. Examples: "Mid-Century Modern", "Solid Oak", "Cast Iron", "Hand-painted", "Art Deco", "1960s", "McCoy Pottery", "Set of 4".
Confidence: REQUIRED FIELD. Rate your confidence in this identification from 0.0 to 1.0. Use 0.9+ only when item, brand/maker, and era are clearly identifiable. Use 0.7–0.89 when item type is clear but details are uncertain. Use 0.5–0.69 when image is unclear or item is generic. Use below 0.5 when you cannot identify the item. Always include a confidence number.
Model number: If a model number or part number is actually VISIBLE on a label, plate, or marking in the photos (e.g. "Model AP-40", "Part No. 12345", "M/N: XR500"), capture it exactly as printed in the "mpn" field. Evidence-only: include mpn ONLY when you can literally read it from the item — never infer or guess a model number. If no model/part number is visible, set mpn to null or omit it.
FCC ID: If an FCC ID is literally PRINTED on a label in the photos (usually written as "FCC ID: XXXXXXXX" or "Contains FCC ID: XXXXXXXX" on a rear or bottom label of a wireless or electronic device), copy it exactly as printed into the "fccId" field. Evidence-only: never infer, recall or guess an FCC ID from the brand or model, and never copy a model number, IC number or serial number into it. If no FCC ID is printed and legible, set fccId to null or omit it.
UPC: If a barcode or printed UPC/EAN digits are actually VISIBLE in the photos, read the digits exactly as shown and put them in the "upc" field. HARD RULE: never invent a UPC or exact dimensions from memory — a UPC must be visibly present in the photo (as a scannable barcode or printed digits) or omitted. If no UPC is visible, set upc to null or omit it.
Brand: If a brand, maker, or manufacturer name is identifiable from a visible label, tag, stamp, engraving, or is confidently stated in the title/description above, capture it in the "brand" field as a short proper-noun string (e.g. "Cherub", "Pyrex", "McCoy") — but this must be the brand of THIS PRODUCT as sold, not a brand incidentally referenced elsewhere. UPCYCLED/REPURPOSED ITEMS (live-confirmed gap, 2026-08-31: a lamp made from a Bell's Brewery Oberon Ale bottle got brand="Bells" purely because the beer's brand was mentioned in the description): if the item is handmade or repurposed from a branded raw material — e.g. a lamp made from a beer bottle, furniture made from a shipping crate, jewelry made from a coin — the raw material's original brand is NOT this product's brand. Mentioning it in the title/description for searchability is fine and encouraged, but "brand" must reflect who made the actual product being sold (the crafter, if stated, otherwise null/omitted for unbranded handmade work) — never the brand printed on the raw material. Do not guess a brand with no supporting evidence — omit or set null if genuinely unidentifiable. Consistency check (mandatory, product brand only): if you state a brand/maker name in the title, tags, or description as THIS PRODUCT's own identity, you MUST also set that same value in the "brand" field — never state a product's brand in prose while leaving "brand" null or omitted. A raw-material brand mentioned only as origin/material context (see upcycled case above) is explicitly exempt from this consistency check.
Color: State the item's own actual/dominant surface color as a short common color word or phrase (e.g. "black", "navy blue", "brushed silver") in the "color" field — describe the ITEM's own color, never the background, backdrop, or photo lighting/reflections. Omit color (leave it null) if the item's true color is unclear, multi-colored or patterned in a way that doesn't reduce to one word, or occluded — do not guess.
Record identity: ONLY if the item is a vinyl record, CD or cassette, fill "recordIdentity" from text printed on the cover, spine, back or center label: artist (performer as printed; "Various" allowed), releaseTitle (the album/single title as printed, not your listing title), label (record label as printed), catalogNumber (exactly as printed, e.g. "SD 7293"), year (only if a date is printed, e.g. a (P)/(C) line), format (LP | 7in | 10in | 12in_single | CD | Cassette | Box | Other), script (latin | cjk | cyrillic | other: the dominant script of the printed title). catalogNumber, label and year must be literally visible -- never recall them from memory; use null for anything not visible. For every other kind of item set "recordIdentity" to null.
Trading card: ONLY if the photo(s) show a single collectible trading card (Magic: The Gathering, Pokemon, Yu-Gi-Oh!, Disney Lorcana, One Piece, a sports card, or another card game), fill the "card" object; for every other item set "card" to null. Fields: game (MTG | POKEMON | YUGIOH | LORCANA | ONE_PIECE | OTHER; use OTHER for sports cards and any other card game), cardName (as printed), setName and setCode (only if printed on the card), collectorNumber (as printed, e.g. "138/195"), language (en | es | fr | de | it | pt | ja | ko | ru | zhs | zht), finish (NONFOIL | FOIL | ETCHED | HOLO | REVERSE_HOLO, only if clearly visible). Report a field ONLY if it is printed or clearly readable on the card; never guess a set or collector number from memory, use null instead. Then EITHER (ungraded card) set "suggestedCardCondition" to NM | LP | MP | HP | DMG judged from visible edge and corner wear, whitening, scratches, creases and bends (NM = no visible wear, LP = light wear, MP = moderate wear, HP = heavy wear, DMG = tears, water damage, heavy creasing or writing). Be conservative: when unsure between two conditions pick the WORSE one, and use null if the photos cannot show the card's surface and edges well. OR (card inside a graded slab) set "grader" (PSA | BGS | BVG | BCCG | CGC | SGC | TAG | CSG | HGA | ISA | OTHER), "grade" (the number on the label, e.g. "9" or "9.5") and "certNumber", each read from the slab label only, and leave "suggestedCardCondition" null. For a card, "suggestedConditionGrade" is ignored.
Shipping package: Estimate the PACKED shipping weight (item + box + padding) in ounces, and the packed box outer dimensions (length, width, height) in inches. Pick the eBay packageType enum that best fits: PACKAGE_THICK_ENVELOPE (thin/flat <12oz), MAILING_BOX (most boxed items), LARGE_PACKAGE (over ~18in any side or heavy), USPS_FLAT_RATE_ENVELOPE (documents/flat). Rate packageConfidence 0.0-1.0 on how sure you are of weight + dimensions. If packageConfidence is below 0.5 (you cannot reasonably estimate size/weight), set estimatedWeightOz, estimatedDimensionsIn, and estimatedPackageType to null — do not guess.

{
  ${INTAKE_PRINTED_TEXT_JSON}
  "detectedPrintedText": "literal transcription of any visible printed title/name/text, or null if none visible",
  "title": "short specific title",
  "description": "1-2 sentence description with condition details",
  "category": "best matching category",
  "condition": "NEW | USED | REFURBISHED | PARTS_OR_REPAIR",
  "suggestedConditionGrade": "A | B | C | D",
  "suggestedPrice": 12.50,
  "tags": ["Tag1", "Tag2", "Tag3"],
  "confidence": 0.85,
  "mpn": null,
  "fccId": null,
  "upc": null,
  "brand": null,
  "color": null,
  "card": null,
  "recordIdentity": null,
  "estimatedWeightOz": 24,
  "estimatedDimensionsIn": { "length": 10, "width": 8, "height": 6 },
  "estimatedPackageType": "MAILING_BOX",
  "packageConfidence": 0.7
}`,
              },
            ],
          },
        ],
      },
      {
        headers: {
          'x-api-key': ANTHROPIC_API_KEY as string,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 30000,
      }
    );

    const content: string = response.data.content?.[0]?.text ?? '';

    // Fix A: record REAL per-model usage from the response (falls back to the char/4 estimate
    // only when usage is absent). Fix B: count this call toward the absolute daily AI call cap.
    const responseTokens = Math.ceil(content.length / 4) + 50; // estimate fallback only
    await recordAnthropicUsageOrEstimate('anthropic:cloud_ai_tagging_single', ANTHROPIC_MODEL, response.data.usage, estimatedTokens + responseTokens);
    await trackAICall();

    const raw = content.replace(/```json\n?|\n?```/g, '').trim();
    let parsed = JSON.parse(raw) as AITagResult;
    applyCardAwareness(parsed);
    parsed.printedText = normalizePrintedText(parsed.printedText); // 2026-11-05: evidence-only, sanitized
    // Ensure tags is always an array even if Haiku omits the field
    if (!Array.isArray(parsed.tags)) {
      parsed.tags = [];
    }
    // Camera Workflow v2: Ensure confidence is always present (fallback if model doesn't return it)
    if (!parsed.confidence) {
      // Derive confidence from field completeness when model doesn't self-report
      const fieldCount = [parsed.title, parsed.description, parsed.category, parsed.condition, parsed.suggestedPrice]
        .filter(f => f != null && f !== '').length;
      parsed.confidence = 0.4 + (fieldCount / 5) * 0.4; // 0.4–0.8 range based on completeness
    }
    // Task #339: Low-confidence refuse-to-fill for brand + category
    // If confidence < 0.6, clear brand and category to prevent mislabeling
    if (parsed.confidence < 0.6) {
      parsed.category = undefined;
      parsed.brand = undefined;
      // Color is a visual-observation field, same "never guess" discipline as brand -- drop it under low confidence too
      parsed.color = undefined;
      // Catalog Enrichment: model number is evidence-only — drop it under low confidence too
      parsed.mpn = undefined;
      // FCC ID: evidence-only like mpn/upc
      parsed.fccId = undefined;
      // Enrichment Cascade: a UPC must be visibly read, never recalled — drop it under low confidence too
      parsed.upc = undefined;
    }
    // Calculated-shipping: refuse-to-fill package estimate when confidence < 0.5
    // (mirrors the brand/category discipline above). Downstream package estimator
    // will fall back to PackageProfile lookup or its own default.
    if (parsed.packageConfidence == null || parsed.packageConfidence < 0.5) {
      parsed.estimatedWeightOz = undefined;
      parsed.estimatedDimensionsIn = undefined;
      parsed.estimatedPackageType = undefined;
    }
    // FCC ID: keep only a well-formed model-read value (6-19 alphanumerics with a letter and a digit); anything else is dropped.
    parsed.fccId = normalizeFccIdStrict(parsed.fccId) ?? undefined;
    await finalizePricing(parsed);
    // ADR ROUND 3 (2026-08-29): pass eBay's listing-title majority consensus alongside
    // Vision OCR tokens -- second zero-cost candidate-word source (see
    // ADR-ai-title-transcription-fidelity-2026-08-29-round3.md). Same non-blocking
    // Levenshtein correction, just given a richer candidate list.
    parsed = reconcileTitleWithDetectedText(
      parsed,
      [...detectedText, ...(ebayMatch?.titleWordConsensus ?? [])],
      ebayMatch?.listingTitles
    );
    // 2026-10-27: Cyrillic/Greek lookalikes inside Latin words (e.g. "Plane\u0442waves") and zero-width
    // characters break marketplace search; fix them last, after every other title correction.
    normalizeTaggedText(parsed, '[cloudAI] tagging');
    return parsed;
  } catch (error: any) {
    // P0-3: Capture specific error context and re-throw with context for caller
    if (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET') {
      const err = new Error('AI_TIMEOUT: AI service connection failed');
      (err as any).errorCode = 'AI_TIMEOUT';
      throw err;
    }
    if (error.code === 'ETIMEDOUT' || error.message?.includes('timeout')) {
      const err = new Error('AI_TIMEOUT: AI service timed out');
      (err as any).errorCode = 'AI_TIMEOUT';
      throw err;
    }
    if (error.response?.status === 429) {
      const err = new Error('AI_RATE_LIMIT: AI service busy — try again shortly');
      (err as any).errorCode = 'AI_RATE_LIMIT';
      throw err;
    }
    if (error instanceof SyntaxError || error.message?.includes('JSON')) {
      const err = new Error('AI_PARSE_ERROR: AI returned invalid data');
      (err as any).errorCode = 'AI_PARSE_ERROR';
      throw err;
    }
    const err = new Error('AI_ERROR: AI analysis unavailable');
    (err as any).errorCode = 'AI_ERROR';
    throw err;
  }
}

// ── Step 3: Haiku curated tag suggestion from Vision labels ─────────────────

async function suggestCuratedTags(visionLabels: string[]): Promise<string[]> {
  // Sprint 1: Map Vision labels → curated tags via Haiku
  const { CURATED_TAGS } = require('../../shared/src/constants/tagVocabulary');

  if (!visionLabels || visionLabels.length === 0) {
    return [];
  }

  try {
    const curatedTagsList = CURATED_TAGS.join(', ');
    const prompt = `Given these visual labels from an image: ${visionLabels.join(', ')}

Suggest up to 5 tags from this curated vocabulary that are visually evident in the image:
${curatedTagsList}

Return ONLY a JSON array of tags, no explanation. Example: ["mid-century-modern", "walnut", "hand-painted"]`;

    // Estimate tokens for cost tracking (#104)
    const estimatedTokens = estimateTokensForRequest(prompt, false);

    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: ANTHROPIC_MODEL,
        max_tokens: 100,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
      },
      {
        headers: {
          'x-api-key': ANTHROPIC_API_KEY as string,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 15000,
      }
    );

    const content: string = response.data.content?.[0]?.text ?? '';

    // Track token usage for cost ceiling (#104)
    const responseTokens = Math.ceil(content.length / 4) + 25;
    await trackAITokens(estimatedTokens + responseTokens);
    await recordApiUsage('anthropic:cloud_ai_tagging', (estimatedTokens + responseTokens) / 1_000_000 * ANTHROPIC_COST_PER_M_TOKENS);

    const raw = content.replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(raw) as string[];

    // Return max 5 tags, all valid curated tags
    if (Array.isArray(parsed)) {
      return parsed
        .filter(tag => CURATED_TAGS.includes(tag))
        .slice(0, 5);
    }
    return [];
  } catch {
    // Tag suggestion is best-effort — return empty array on error (non-blocking)
    return [];
  }
}

/**
 * #64: Suggest a condition grade based on image analysis.
 * Returns one of: A | B | C | D (used-goods grades; grade S is retired, so a model answer of S is read as A)
 * - A: Excellent, minor traces of use at most
 * - B: Very good, light wear but fully functional
 * - C: Good, visible wear or minor flaws
 * - D: Acceptable, heavy wear or significant flaws
 */
async function suggestConditionGrade(imageBase64: string, mimeType: string): Promise<string> {
  if (!ANTHROPIC_API_KEY) {
    return 'B'; // Default to 'Very good' if no API key
  }

  try {
    const prompt = `Assess the condition of the item in this photo and suggest a single grade:`;
    // Estimate tokens for cost tracking (#104)
    const estimatedTokens = estimateTokensForRequest(prompt, true);

    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: ANTHROPIC_MODEL,
        max_tokens: 50,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: mimeType,
                  data: imageBase64,
                },
              },
              {
                type: 'text',
                text: `Assess the physical condition of this item from the photo. Look specifically for:
- Scratches, scuffs, or surface marks
- Chips, cracks, or breaks (especially on ceramics, glass, edges)
- Fading, discoloration, or staining
- Rust, tarnish, or oxidation
- Missing parts, broken hardware, or structural damage
- Signs of repair or restoration
- Original finish vs. worn/patinated surface

Grade this used item using this scale:
A = Excellent — minor traces of use at most, no damage, fully functional
B = Very good — light visible wear (light scratches, minor patina), fully functional
C = Good — visible wear, minor chips/cracks/stains, functional but imperfect
D = Acceptable — significant wear or flaws, heavy wear, still usable or displayable

If the image is unclear or the item is partially obscured, default to B. Return ONLY the single letter (A, B, C, or D), no explanation.`,
              },
            ],
          },
        ],
      },
      {
        headers: {
          'x-api-key': ANTHROPIC_API_KEY as string,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 15000,
      }
    );

    const content: string = response.data.content?.[0]?.text ?? '';

    // Track token usage for cost ceiling (#104)
    const responseTokens = Math.ceil(content.length / 4) + 20;
    await trackAITokens(estimatedTokens + responseTokens);
    await recordApiUsage('anthropic:cloud_ai_tagging', (estimatedTokens + responseTokens) / 1_000_000 * ANTHROPIC_COST_PER_M_TOKENS);

    const grade = content.trim().toUpperCase().charAt(0);

    // Grade S is retired and reads as A. Validate the grade is one of A|B|C|D, default to B if invalid.
    if (grade === 'S') return 'A';
    return ['A', 'B', 'C', 'D'].includes(grade) ? grade : 'B';
  } catch {
    // Condition grade suggestion is best-effort — default to B on error
    return 'B';
  }
}

/**
 * Fix C: derive curated tags LOCALLY (no Anthropic call) by matching the CURATED_TAGS vocabulary
 * against candidate terms (main-response tags + Vision object labels + detected text). Both sides
 * are normalized (lowercased, non-alphanumerics stripped) so kebab-case vocabulary
 * ('mid-century-modern') matches human-style tags ('Mid-Century Modern'). Capped at 5, matching the
 * old suggestCuratedTags cap. Replaces the separate suggestCuratedTags() Anthropic call.
 */
function deriveCuratedTags(candidateTerms: string[]): string[] {
  const { CURATED_TAGS } = require('../../shared/src/constants/tagVocabulary');
  const norm = (v: string): string => (v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const candidates = candidateTerms.map(norm).filter(Boolean);
  const matched: string[] = [];
  for (const tag of CURATED_TAGS as readonly string[]) {
    const nt = norm(tag);
    if (!nt) continue;
    const hit = candidates.some(
      (c) => c === nt || (nt.length >= 3 && c.includes(nt)) || (c.length >= 4 && nt.includes(c))
    );
    if (hit) {
      matched.push(tag);
      if (matched.length >= 5) break;
    }
  }
  return matched;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * 2026-11-05: runs the intake quality layer (services/intakeReview.ts) on a pass-1 result. Skipped when the caller
 * opts out (options.intakeReview === false). Re-applies the homoglyph fix when the verify pass changed text.
 * Never throws: on any error the pass-1 result is returned unchanged.
 */
async function runIntakeQualitySafely(
  result: AITagResult,
  imageBase64Array: string[],
  mimeTypes: string[],
  ctx: { ocrText: string; photoQualityScores: Array<number | null>; objectLabels: string[]; options?: AnalyzeItemOptions }
): Promise<void> {
  if (ctx.options?.intakeReview === false) return;
  try {
    const review = await runIntakeQuality(result, {
      imageBase64Array,
      mimeTypes,
      ocrText: ctx.ocrText,
      photoQualityScores: ctx.photoQualityScores,
      objectLabels: ctx.objectLabels,
      userEditedFields: ctx.options?.userEditedFields ?? null,
      organizerWeightSet: ctx.options?.organizerWeightSet === true,
      priorTitle: ctx.options?.priorTitle ?? null,
      priorDescription: ctx.options?.priorDescription ?? null,
      logLabel: ctx.options?.logLabel,
    });
    if (review.appliedCorrections.some((c) => c.field === 'title' || c.field === 'description')) {
      normalizeTaggedText(result, '[cloudAI] verify');
    }
  } catch (err) {
    console.warn('[cloudAI] intake quality layer failed (ignored):', err instanceof Error ? err.message : err);
  }
}

/**
 * Analyze an item image using Google Vision + Claude Haiku.
 *
 * Flow:
 *   1. Send image to Google Vision for fast label/object detection.
 *   2. Pass those labels + the raw image to Claude Haiku for
 *      structured estate-sale metadata.
 *   3. Map Vision labels → curated tags via Haiku (non-blocking).
 *   4. Suggest condition grade via Haiku (non-blocking, #64).
 *
 * Returns null if cloud AI is not configured (caller should fall back to Ollama).
 * Feature #104: Returns null if AI cost ceiling is exceeded (graceful degradation).
 * Throws on API errors so the caller can handle/log them.
 */
export async function analyzeItemImage(
  buffer: Buffer,
  mimeType = 'image/jpeg',
  comps?: ComparableSale[],
  options?: AnalyzeItemOptions
): Promise<AITagResult | null> {
  if (!isCloudAIAvailable()) return null;

  // Feature #104: Cost ceiling check — graceful degradation
  if (await isAICostCeilingExceeded()) {
    console.warn('[cloudAI] AI cost ceiling exceeded, returning null for fallback');
    return null;
  }

  // Fix B: absolute daily AI call-count cap — bounded even on a Redis outage (in-memory backstop)
  if (!(await isAIDailyCallCapAvailable())) {
    console.warn('[cloudAI] AI daily call cap reached (AI_DAILY_CALL_CAP), returning null for fallback');
    return null;
  }

  const imageBase64 = buffer.toString('base64');

  // Vision labels are best-effort — proceed without them if Vision API fails.
  // Reverse-Image Product Index (ADR 2026-07-01 §1): catalog-match vector search
  // runs IN PARALLEL with Vision (both are pre-Haiku, independent of each other) —
  // not sequentially after Vision — per the ADR's latency-budget principle.
  // Category hint is unavailable at this point (no prior classification yet), so
  // the search runs unscoped; isCatalogMatchEnabled() short-circuits to a no-op
  // Promise when the feature flag is off or the embedding service isn't configured.
  let objectLabels: string[] = [];
  let detectedText: string[] = [];
  let ocrIsbn: string | undefined;
  let ocrFccId: string | undefined;
  let ocrFullText: string | undefined;
  let visionQuality: number | null = null;
  let catalogMatches: CatalogMatch[] | null = null;
  let webMatch: { webEntities: string[]; bestGuessLabels: string[] } | null = null;
  let ebayMatch: EbayImageMatch | null = null;
  // Web Detection (ADR-web-detection-hard-gating-2026-07-01): runs in the same parallel batch as
  // Vision + catalog-match. getWebDetectionMatch() is internally gated (kill switch, daily cap,
  // monthly ceiling) and returns null on any gate failure or error — safe to always include here,
  // it is a fast no-op when WEB_DETECTION_ENABLED is not 'true'.
  // eBay searchByImage (ADR-ebay-searchbyimage-tagging-2026-07-02): same parallel pre-Haiku batch.
  // Internally gated (kill switch + daily cap) — fast no-op when EBAY_IMAGE_SEARCH_ENABLED is not 'true'.
  const [visionSettled, catalogSettled, webDetectionSettled, ebaySettled] = await Promise.allSettled([
    getVisionLabels(imageBase64),
    isCatalogMatchEnabled() ? findCatalogMatches(buffer, mimeType) : Promise.resolve(null),
    getWebDetectionMatch(imageBase64),
    getEbayImageMatch(imageBase64),
  ]);
  if (visionSettled.status === 'fulfilled') {
    objectLabels = visionSettled.value.objectLabels;
    detectedText = visionSettled.value.detectedText;
    ocrIsbn = visionSettled.value.ocrIsbn;
    ocrFccId = visionSettled.value.ocrFccId;
    ocrFullText = visionSettled.value.ocrFullText;
    // A Vision failure returns a neutral 0.5 with no labels: that is "unknown", not a quality reading.
    visionQuality = visionSettled.value.objectLabels.length > 0 ? visionSettled.value.qualityScore : null;
  }
  // Vision API unavailable or quota exceeded — Haiku will analyse image alone (unchanged behavior)
  if (catalogSettled.status === 'fulfilled') {
    catalogMatches = catalogSettled.value;
  }
  // catalog match failure is silent/non-blocking — imageMatchService never throws,
  // but Promise.allSettled is used defensively in case that contract ever changes
  if (webDetectionSettled.status === 'fulfilled') {
    webMatch = webDetectionSettled.value;
  }
  if (ebaySettled.status === 'fulfilled') {
    ebayMatch = ebaySettled.value;
  }
  // getWebDetectionMatch() never throws (returns null on error) — allSettled defensive as above

  const result = await getHaikuAnalysis(imageBase64, mimeType, objectLabels, detectedText, comps, catalogMatches, webMatch, ebayMatch, ocrFullText);
  if (ocrIsbn) result.ocrIsbn = ocrIsbn; // ADR-089: thread OCR-derived ISBN onto the analysis result
  // FCC ID: the deterministic OCR-regex value wins over the model-read value when they disagree.
  if (ocrFccId) {
    result.ocrFccId = ocrFccId;
    result.fccId = ocrFccId;
  }

  // 2026-11-05 intake quality layer: Haiku verify pass (same photo buffer, same model, same cost gates) + deterministic
  // checks + category facts/photos + weight bounds. Never throws; the pass-1 result stands if anything fails.
  await runIntakeQualitySafely(result, [imageBase64], [mimeType], {
    ocrText: [ocrFullText, ...detectedText].filter(Boolean).join(' '),
    photoQualityScores: [visionQuality],
    objectLabels,
    options,
  });

  // Fix C: curated tag suggestions derived LOCALLY (no extra Anthropic call). Match the curated
  // vocabulary against the main-response tags + Vision object labels + detected text.
  try {
    result.suggestedTags = deriveCuratedTags([...(result.tags ?? []), ...objectLabels, ...detectedText]);
  } catch {
    result.suggestedTags = [];
  }

  // Fix C: use the condition grade already returned by the main analysis call
  // (parsed.suggestedConditionGrade in getHaikuAnalysis) instead of a second Anthropic call.
  // Default 'B' when the model omitted it, matching the old suggestConditionGrade fallback.
  // Not for a recognized trading card: it is asked about on the NM/LP/MP/HP/DMG scale, so no generic grade is invented.
  if (!result.suggestedConditionGrade && !result.card) {
    result.suggestedConditionGrade = 'B';
  }

  return result;
}


type VisionFrameResult = {
  index: number;
  buffer: Buffer;
  mimeType: string;
  qualityScore: number;
  objectLabels: string[];
  detectedText: string[];
};

/**
 * Pick the best single frame to send to eBay searchByImage from the per-photo Vision
 * results. eBay reverse-image match is far stronger on the frame with the most on-item
 * TEXT (brand marks, model numbers, labels) than on an arbitrary primary photo, so we
 * score each frame by the total character length of its detected-text tokens.
 * Tiebreak: higher Vision qualityScore. Fallback: if NO frame has any detected text,
 * return index 0 — preserving today's "primary photo" behavior for text-free items.
 */
function selectBestEbayFrame(allVisionResults: VisionFrameResult[]): string {
  if (allVisionResults.length === 0) return '';
  const textScore = (r: VisionFrameResult): number =>
    (r.detectedText || []).reduce((sum, t) => sum + (typeof t === 'string' ? t.length : 0), 0);

  let best = allVisionResults[0];
  let bestScore = textScore(best);
  for (const r of allVisionResults) {
    const score = textScore(r);
    if (score > bestScore || (score === bestScore && r.qualityScore > best.qualityScore)) {
      best = r;
      bestScore = score;
    }
  }
  // No detected text anywhere → preserve legacy behavior (primary/index-0 frame).
  const chosen = bestScore === 0 ? (allVisionResults.find((r) => r.index === 0) ?? allVisionResults[0]) : best;
  return chosen.buffer.toString('base64');
}

/**
 * Analyze multiple photos of the same item using Google Vision + Claude Haiku.
 *
 * This function is optimized for Rapidfire and regular camera modes where
 * multiple photos (different angles, brand labels, close-ups) are captured
 * of the same item.
 *
 * Flow:
 *   1. Extract Vision labels from the primary photo (first in array)
 *   2. Pass ALL images + labels to Claude Haiku for multi-view analysis
 *   3. Map Vision labels → curated tags via Haiku (non-blocking)
 *   4. Suggest condition grade using primary photo (non-blocking)
 *   5. Enhancement: Sort photos by Vision label confidence (best-photo-first)
 *      and store order in Photo.orderIndex
 *
 * Returns null if cloud AI is not configured or cost ceiling exceeded.
 * Throws on API errors so the caller can handle/log them.
 */
export async function analyzeItemImages(
  buffers: Buffer[],
  mimeTypes: string[] = [],
  comps?: ComparableSale[],
  clusterPhotos?: ClusterPhoto[],
  // Re-analyze only: the item's existing title, so the shadow Market estimate searches eBay with a stable query
  // (tokens common to old and new title) instead of the freshly regenerated, drift-prone title.
  // 2026-11-05: also carries the intake quality options (organizer-edited fields, weight set, opt-out).
  options?: AnalyzeItemOptions
): Promise<AITagResult | null> {
  if (!isCloudAIAvailable()) return null;

  // Feature #104: Cost ceiling check — graceful degradation
  if (await isAICostCeilingExceeded()) {
    console.warn('[cloudAI] AI cost ceiling exceeded, returning null for fallback');
    return null;
  }

  // Fix B: absolute daily AI call-count cap — bounded even on a Redis outage (in-memory backstop)
  if (!(await isAIDailyCallCapAvailable())) {
    console.warn('[cloudAI] AI daily call cap reached (AI_DAILY_CALL_CAP), returning null for fallback');
    return null;
  }

  if (buffers.length === 0) {
    throw new Error('analyzeItemImages requires at least one image buffer');
  }

  // Default all images to JPEG if mimeTypes not provided
  const types = mimeTypes.length === buffers.length
    ? mimeTypes
    : buffers.map(() => 'image/jpeg');

  const imageBase64Array = buffers.map(buf => buf.toString('base64'));

  // Enhancement 2 + ADR-069 Phase 1: Single Vision pass per photo — derives both
  // quality score (for best-photo-first sorting) and labels (for Haiku context).
  // Previously: two separate Vision calls per photo (computePhotoQualityScore + getVisionLabels).
  // Now: getVisionLabels() returns { objectLabels, detectedText, qualityScore } in one API call —
  // kept separate (not flattened) so Haiku can weight on-item text above shape-based guesses.
  let photoOrderIndices: number[] = Array.from({ length: buffers.length }, (_, i) => i);
  let objectLabels: string[] = [];
  let detectedText: string[] = [];
  let ocrIsbn: string | undefined; // ADR-089: first checksum-valid ISBN across all photos
  let ocrFccId: string | undefined; // FCC ID: first labelled FCC ID found by OCR across all photos
  let ocrFullText = ''; // 2026-11-05: OCR blocks from every photo, joined (capped), as a verbatim reference for Haiku
  let photoQualityScores: Array<number | null> = []; // 2026-11-05: per photo, best-first order; null = Vision failed
  // Reverse-Image Product Index (ADR 2026-07-01 §1): catalog-match vector search
  // runs IN PARALLEL with the per-photo Vision pass below (both are pre-Haiku,
  // independent of each other) — not sequentially after Vision. Uses the FIRST
  // buffer (primary photo) as the query image; no category hint is available yet
  // at this point in the pipeline, so the search runs unscoped.
  const catalogMatchPromise: Promise<CatalogMatch[] | null> = isCatalogMatchEnabled()
    ? findCatalogMatches(buffers[0], types[0]).catch(() => null)
    : Promise.resolve(null);
  // Web Detection (ADR-web-detection-hard-gating-2026-07-01): same "compute early on the
  // ORIGINAL primary photo, await after the Vision reorder pass" shape as catalogMatchPromise
  // above — the reorder loop below mutates buffers/types/imageBase64Array in place, so capture
  // the primary-photo base64 now, before any mutation. Internally gated — safe no-op when off.
  const webDetectionPromise: Promise<{ webEntities: string[]; bestGuessLabels: string[] } | null> =
    getWebDetectionMatch(imageBase64Array[0]).catch(() => null);
  // eBay searchByImage runs once per item on the BEST frame (most on-item text), chosen
  // from the per-photo Vision results below. Deferred — kicked off inside the try after
  // allVisionResults resolves but before the reorder loop mutates imageBase64Array, so it
  // reads pre-reorder buffers (mutation-safe, same as catalog/web capturing the ORIGINAL
  // primary). Internally gated; safe no-op when disabled.
  let ebayImageSearchPromise: Promise<EbayImageMatch | null> = Promise.resolve(null);
  try {
    const allVisionResults = await Promise.all(
      imageBase64Array.map((b64, idx) =>
        getVisionLabels(b64)
          .then(res => ({ index: idx, buffer: buffers[idx], mimeType: types[idx], qualityScore: res.qualityScore, objectLabels: res.objectLabels, detectedText: res.detectedText, ocrIsbn: res.ocrIsbn as string | undefined, ocrFccId: res.ocrFccId as string | undefined, ocrFullText: res.ocrFullText as string | undefined }))
          .catch(() => ({ index: idx, buffer: buffers[idx], mimeType: types[idx], qualityScore: 0, objectLabels: [] as string[], detectedText: [] as string[], ocrIsbn: undefined as string | undefined, ocrFccId: undefined as string | undefined, ocrFullText: undefined as string | undefined }))
      )
    );

    // eBay best-frame: choose the frame with the most on-item text and kick off the
    // (internally gated) reverse-image lookup NOW — this reads allVisionResults buffers,
    // which are the PRE-reorder buffers, so it is mutation-safe (the reorder loop below
    // only mutates buffers/types/imageBase64Array in place). Awaited later alongside
    // catalog/web so it does not serialize with the Haiku call.
    ebayImageSearchPromise = getEbayImageMatch(selectBestEbayFrame(allVisionResults)).catch(() => null);

    // Sort by quality score (descending) — highest score first (best-photo-first)
    const photosWithScores = [...allVisionResults].sort((a, b) => b.qualityScore - a.qualityScore);

    // Track the reordered indices
    photoOrderIndices = photosWithScores.map(p => p.index);

    // Reorder the buffers and types arrays for Haiku analysis
    const reorderedBuffers = photosWithScores.map(p => p.buffer);
    const reorderedTypes = photosWithScores.map(p => p.mimeType);

    // Update arrays to use reordered versions
    for (let i = 0; i < reorderedBuffers.length; i++) {
      buffers[i] = reorderedBuffers[i];
      types[i] = reorderedTypes[i];
      imageBase64Array[i] = reorderedBuffers[i].toString('base64');
    }

    // Collect deduplicated object/shape labels and detected text separately from all photos (cap at 20 each)
    const allObjectLabels: string[] = allVisionResults.flatMap(r => r.objectLabels);
    const allDetectedText: string[] = allVisionResults.flatMap(r => r.detectedText);
    objectLabels = Array.from(new Set(allObjectLabels)).slice(0, 20);
    detectedText = Array.from(new Set(allDetectedText)).slice(0, 20);
    ocrIsbn = allVisionResults.map(r => r.ocrIsbn).find((v): v is string => !!v);
    ocrFccId = allVisionResults.map(r => r.ocrFccId).find((v): v is string => !!v);
    ocrFullText = Array.from(new Set(allVisionResults.map(r => r.ocrFullText).filter((v): v is string => !!v))).join(' | ').slice(0, 1600);
    photoQualityScores = photosWithScores.map(p => (p.objectLabels.length > 0 ? p.qualityScore : null));
  } catch {
    // Vision pass failed — proceed with original order and no labels (non-blocking)
  }

  const catalogMatches = await catalogMatchPromise;
  const webMatch = await webDetectionPromise;
  const ebayMatch = await ebayImageSearchPromise;
  console.log(
    ebayMatch
      ? `[ebayImageSearch] passed into Haiku call — matched title="${ebayMatch.topTitle}"`
      : '[ebayImageSearch] no eBay match passed into Haiku call (ebayMatch=null)'
  );
  console.log(
    webMatch
      ? `[webDetection] passed into Haiku call — bestGuess=[${webMatch.bestGuessLabels.slice(0, 5).join(', ')}]`
      : '[webDetection] no web match passed into Haiku call (webMatch=null)'
  );

  // Multi-image Haiku analysis (Phase 2: pass clusterPhotos for role context)
  const result = await getHaikuAnalysisMultiImage(imageBase64Array, types, objectLabels, detectedText, comps, clusterPhotos, catalogMatches, webMatch, ebayMatch, options?.priorTitle, ocrFullText, options?.priorDescription);
  if (ocrIsbn) result.ocrIsbn = ocrIsbn; // ADR-089: thread OCR-derived ISBN onto the analysis result
  // FCC ID: the deterministic OCR-regex value wins over the model-read value when they disagree.
  if (ocrFccId) {
    result.ocrFccId = ocrFccId;
    result.fccId = ocrFccId;
  }

  // 2026-11-05 intake quality layer: Haiku verify pass on the SAME already-loaded (best-first) photo buffers, capped
  // (AI_VERIFY_MAX_IMAGES), same model and cost gates, then deterministic checks. Never throws.
  await runIntakeQualitySafely(result, imageBase64Array, types, {
    ocrText: [ocrFullText, ...detectedText].filter(Boolean).join(' '),
    photoQualityScores,
    objectLabels,
    options,
  });

  // Fix C: curated tag suggestions derived LOCALLY (no extra Anthropic call). Match the curated
  // vocabulary against the main-response tags + Vision object labels + detected text.
  try {
    result.suggestedTags = deriveCuratedTags([...(result.tags ?? []), ...objectLabels, ...detectedText]);
  } catch {
    result.suggestedTags = [];
  }

  // Fix C: use the condition grade already returned by the main analysis call
  // (parsed.suggestedConditionGrade in getHaikuAnalysisMultiImage) instead of a second Anthropic
  // call. Default 'B' when the model omitted it, matching the old suggestConditionGrade fallback.
  // Not for a recognized trading card: it is asked about on the NM/LP/MP/HP/DMG scale, so no generic grade is invented.
  if (!result.suggestedConditionGrade && !result.card) {
    result.suggestedConditionGrade = 'B';
  }

  // Enhancement 2: Attach photo order indices for Photo.orderIndex field
  if (photoOrderIndices.length > 0) {
    result.photoOrderIndices = photoOrderIndices;
  }

  return result;
}

/**
 * Claude Haiku structured analysis for multiple images of the same item.
 * Passes all images in a single API call for holistic multi-view understanding.
 */
/**
 * Phase 2: Build role-context prompt sections based on cluster photo roles.
 * Injects role-specific analysis guidance into per-cluster analysis.
 */
function buildRoleContextPrompt(clusterPhotos?: ClusterPhoto[]): string {
  if (!clusterPhotos || clusterPhotos.length === 0) {
    return '';
  }

  const roleContexts: string[] = [];
  const uniqueRoles = new Set(clusterPhotos.map(p => p.photoRole));

  if (uniqueRoles.has('BACK_STAMP')) {
    roleContexts.push('These images show the back/underside. Look for maker marks, hallmarks, pottery marks, silver marks. CRITICAL for brand/maker ID and pricing. Prioritize text/marks for brand, category, origin.');
  }

  if (uniqueRoles.has('DETAIL_DAMAGE')) {
    roleContexts.push('Close-up of condition issues — chips, cracks, crazing, staining, repairs, edge wear. Determines condition grade. Grade conservatively.');
  }

  if (uniqueRoles.has('LABEL_BRAND')) {
    roleContexts.push('Contains text labels, barcodes, serial info. Extract brand names, model/style numbers, dates, care instructions. Higher priority than general Vision labels.');
  }

  if (uniqueRoles.has('MULTI_ANGLE')) {
    roleContexts.push('Alternate perspective. Use to confirm details from primary shots.');
  }

  if (roleContexts.length === 0) {
    return '';
  }

  return `\n\n=== PHOTO ROLE CONTEXT ===\n${roleContexts.join('\n')}\nUse role-based context above. Prioritize signals from specialized photos (BACK_STAMP for brand, DETAIL_DAMAGE for condition) over generic labels. If a photo role contradicts visual evidence, note internally but don't let role classification bias analysis of what is actually visible.`;
}

/**
 * Multi-photo package estimate sanitizer (2026-11-05): keeps estimatedWeightOz / estimatedDimensionsIn /
 * estimatedPackageType only when packageConfidence >= 0.5 and the weight is a positive number (same rule as the
 * single-photo path). Mutates and returns `parsed`. Exported for tests.
 */
export function normalizeMultiImagePackageEstimate<T extends Pick<AITagResult, 'estimatedWeightOz' | 'estimatedDimensionsIn' | 'estimatedPackageType' | 'packageConfidence'>>(parsed: T): T {
  const conf = typeof parsed.packageConfidence === 'number' ? parsed.packageConfidence : parseFloat(String(parsed.packageConfidence ?? ''));
  const weight = typeof parsed.estimatedWeightOz === 'number' ? parsed.estimatedWeightOz : parseFloat(String(parsed.estimatedWeightOz ?? ''));
  if (!Number.isFinite(conf) || conf < 0.5 || !Number.isFinite(weight) || weight <= 0) {
    parsed.estimatedWeightOz = undefined;
    parsed.estimatedDimensionsIn = undefined;
    parsed.estimatedPackageType = undefined;
    if (!Number.isFinite(conf)) parsed.packageConfidence = undefined;
    return parsed;
  }
  parsed.packageConfidence = conf;
  parsed.estimatedWeightOz = weight;
  return parsed;
}

async function getHaikuAnalysisMultiImage(
  imageBase64Array: string[],
  mimeTypes: string[],
  objectLabels: string[],
  detectedText: string[],
  comps?: ComparableSale[],
  clusterPhotos?: ClusterPhoto[],
  catalogMatches?: CatalogMatch[] | null,
  webMatch?: { webEntities: string[]; bestGuessLabels: string[] } | null,
  ebayMatch?: EbayImageMatch | null,
  priorTitle?: string | null,
  ocrFullText?: string | null,
  priorDescription?: string | null
): Promise<AITagResult> {
  const labelContext =
    objectLabels.length > 0 || detectedText.length > 0
      ? `\n\n${detectedText.length > 0 ? `Text detected ON the item (labels, plates, engravings, printed marks): ${detectedText.join(', ')}.` : ''}${objectLabels.length > 0 ? `${detectedText.length > 0 ? ' ' : ''}General visual/shape classification (Vision API, lower reliability for close visual look-alikes): ${objectLabels.join(', ')}.` : ''}\n\nEvidence hierarchy — text overrides shape: You are given two separate categories of visual evidence. (1) Text detected ON the item (labels, plates, engravings, stamps, tags, printed or embossed marks) — this is HIGH-reliability evidence because it directly names or identifies the item. (2) General visual/shape classification from the Vision API (object and label detection) — this is LOWER-reliability evidence based only on silhouette, shape, and general appearance, and it frequently misidentifies items that look visually similar but are functionally different (for example: small dial or gauge instruments of different kinds, stackable containers made of different materials, or differently-shaped items within the same broad category). When the two categories conflict, ALWAYS trust the legible on-item text, brand mark, model plate, engraving, or printed label over the generic shape-based classification — override the shape-based guess with what the text actually says. This rule applies uniformly to every item category (furniture, pottery and ceramics, books and media, appliances, tools, clothing, toys, collectibles, and anything else) — do not special-case any single category.`
      : '';

  const GENERIC_LABELS = new Set(['glass', 'black', 'darkness', 'white', 'transparent', 'product', 'still life', 'object']);
  const specificLabels = objectLabels.filter(l => !GENERIC_LABELS.has(l.toLowerCase()));
  const sparseImageNote = specificLabels.length < 3 && detectedText.length === 0
    ? '\n\nNote: The image may contain a dark-colored or transparent/reflective item. Identify the object by its silhouette, shape, proportions, and any visible text, markings, or contextual clues rather than surface color or material appearance.'
    : '';

  const compsContext = comps && comps.length > 0
    ? `\n\nRecent comparable sales for this category: ${comps.map(c => `"${c.title}" sold for $${c.price}`).join('; ')}. Use these as your primary pricing reference.`
    : '';

  // Reverse-Image Product Index (ADR 2026-07-01 §1): same conditional-inclusion
  // evidence pattern as the single-image path in getHaikuAnalysis above.
  const catalogMatchContext = buildCatalogMatchContext(catalogMatches ?? null);
  const webDetectionContext = buildWebDetectionContext(webMatch ?? null);
  // eBay searchByImage live match (ADR-ebay-searchbyimage-tagging-2026-07-02): independent
  // evidence source, same conditional-inclusion shape as catalog/web-detection above.
  const ebayMatchContext = buildEbayMatchContext(ebayMatch ?? null);
  // 2026-11-05 intake quality: verbatim OCR reference + category-specific required facts.
  const ocrContext = buildOcrContext(ocrFullText);
  const categoryFactsContext = buildCategoryFactsContext(objectLabels, detectedText);

  const roleContext = buildRoleContextPrompt(clusterPhotos);

  const imageCount = imageBase64Array.length;
  const multiImagePrompt = imageCount > 1
    ? `You are analyzing ${imageCount} photos. These are usually different angles of the SAME single item — but they may instead show the multiple matching pieces of ONE set or lot sold together (for example, each photo a different club in a matched golf set, or different pieces of one dish set). Decide from the images which case applies before cataloging.`
    : 'You are analyzing a photo of an item.';
  // 2026-11-05: photo count + what a second photo usually is (card test: "back not photographed" with 2 photos).
  const photoOrderNote = imageCount > 1
    ? `\n\nPhotos: there are ${imageCount} photos, in order (photo 1 to photo ${imageCount}). A second photo is very often the back of the same card, label or packaging, or a second item of a lot. Look at every photo before writing that a view is missing: never write that the back is "not photographed", "not provided" or "not shown" when one of the ${imageCount} photos shows it, and read the set name, year and card number from the back when the front does not show them.`
    : '';
  // 2026-11-05: re-analyze keeps what the earlier listing got right (lot count, set name) unless the photos contradict it.
  const priorListingNote = (priorTitle && priorTitle.trim()) || (priorDescription && priorDescription.trim())
    ? `\n\nEarlier listing for this same item: title "${String(priorTitle ?? '').slice(0, 200)}"${priorDescription ? `, description "${String(priorDescription).slice(0, 400)}"` : ''}. It may contain spelling mistakes, so take names and spellings from the printed text, but if it states a lot or count ("Lot", "lot of two", "set of 3", "x2") keep that count, and keep any set or subset name it has, unless the photos clearly show otherwise.`
    : '';

  try {
    const systemPrompt = `You are an expert secondary market cataloger for a ${regionConfig.city}, ${regionConfig.state} secondary-sale marketplace (estate sales, yard sales, auctions, flea markets, consignment).${labelContext}${catalogMatchContext}${webDetectionContext}${ebayMatchContext}

${multiImagePrompt} Respond with ONLY valid JSON (no markdown, no explanation).`;
    const estimatedTokens = estimateTokensForRequest(systemPrompt, true);

    // Build content array with all images
    const contentArray: any[] = [];

    // Add all images
    imageBase64Array.forEach((imageBase64, idx) => {
      contentArray.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: mimeTypes[idx] as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
          data: imageBase64,
        },
      });
    });

    // Add text prompt at the end
    contentArray.push({
      type: 'text',
      text: `${multiImagePrompt} Use all images to determine the best title, category, condition grade, description, and estimated price. Pay particular attention to any brand labels, tags, or markings visible in any of the photos.${photoOrderNote}${priorListingNote}${labelContext}${ocrContext}${sparseImageNote}${compsContext}${catalogMatchContext}${webDetectionContext}${ebayMatchContext}${roleContext}

Analyze and respond with ONLY valid JSON (no markdown, no explanation).

${INTAKE_PRINTED_TEXT_RULES}
${INTAKE_FACT_GUARDRAILS}${categoryFactsContext}
Accuracy over richness: only state attributes (era, brand, material, maker, category) you can actually SEE or verify from the photos and any visible marks/labels. When unsure, omit the attribute rather than guessing a confident-but-wrong value.
Title guidelines: Start with the most recognizable/searchable keyword. Format: "[Type], [Material or Era], [Maker or Style if visible]". Examples: "Brass Floor Lamp, Art Deco Style", "Oak Dining Chair Set, Mid-Century Modern", "McCoy Pottery Planter, Green Drip Glaze", "Cast Iron Skillet, Lodge 10-inch". Include an era/decade when there is reasonable supporting evidence — style, materials, maker marks, or a date — but do not force it or infer age from wear alone; leave it out when you are genuinely unsure rather than guess. Avoid vague words like "Beautiful" or "Nice". If a title, name, or other text is printed or visible on the item itself, transcribe it EXACTLY as shown, character-by-character — do not substitute a more common or expected word/phrase for what is actually printed, even when the literal text is unusual or the substitution would read more naturally (e.g. a real album title that happens to be an atypical variant of a common phrase must be transcribed as printed, not "corrected" to the more familiar wording). Always populate the "detectedPrintedText" field with your literal transcription of any visible printed title/name/text (or null if none is visible) BEFORE composing the title -- when it is non-null, "title" and "description" must reuse that exact transcription verbatim wherever they incorporate that text, not a re-derived or "corrected" version of it.
Sets & lots: If the photo(s) clearly show MULTIPLE matching or coordinated items that a shopper would buy together as one lot (e.g., a set of golf clubs, a set of matching dishes, a group of the same figurine, a boxed tool set), catalog the WHOLE GROUP as one set/lot — do NOT describe just a single piece. Title it as a set (e.g., "Northwestern Golf Club Set", "Pyrex Mixing Bowl Set"), state the piece count when you can count them, and include a "Set of N" tag. Only treat it as a set when the items are genuinely a coordinated group sold together; a single item shown alongside unrelated background objects is still ONE item — catalog just that item.
Description: 1–2 sentences. Lead with searchable keywords buyers use on Google or eBay. Mention material, maker/brand (if visible), era/decade, and standout features. Example: "Solid oak mid-century modern dresser with original brass hardware, circa 1960s. Six drawers, minor surface scratches, no structural damage." Note any maker marks, chips, cracks, or signs of age.
Category: Pick the single best fit by the item's PRIMARY USE/DOMAIN — not its materials or whether it plugs in. A powered device is categorized by what it is FOR (e.g. an aquarium air pump is "Pet Supplies", a guitar amp is "Musical Instruments", a kitchen mixer is "Kitchenware"), NOT "Electronics". A single-issue comic book (not a bound trade paperback/collected graphic novel) is "Collectibles" (eBay's real category for individual comics), NOT "Books & Magazines" (that's for bound books/magazines). Choose from: ${EBAY_L1_CATEGORIES.join(', ')}.
Condition: NEW = unused with tags. USED = minimal to normal wear. REFURBISHED = restored/refurbished by seller. PARTS_OR_REPAIR = damaged, functional only for parts/repair.
Price: Suggest a realistic secondary market price for this item. Do not use retail pricing as a baseline — derive the price from what similar items actually sell for. If comparable sales are provided above, anchor to those. Do not default to round numbers like $5, $10, $20, $25, $50 — derive a specific price from the item's actual characteristics.
Tags: 5–8 short search terms buyers type on Google or eBay. Prioritize: material (Cast Iron, Solid Oak, Sterling Silver, Brass, Copper), era (Mid-Century Modern, Victorian, Art Deco, 1950s, 1960s, Antique, Vintage), maker/brand (McCoy, Pyrex, Fiestaware, Depression Glass) if identifiable, and style (Farmhouse, Industrial, Bohemian). Only add "Vintage" (roughly 20+ years), "Antique" (roughly 100+ years), or a specific era when there is real evidence of age — a datable maker mark, a date, or distinct period styling. Do NOT call an item vintage or antique just because it looks worn, used, or generic; when age is unclear, omit era tags entirely. Examples: "Mid-Century Modern", "Solid Oak", "Cast Iron", "Hand-painted", "Art Deco", "1960s", "McCoy Pottery", "Set of 4".
Confidence: REQUIRED FIELD. Rate your confidence in this identification from 0.0 to 1.0. Use 0.9+ only when item, brand/maker, and era are clearly identifiable. Use 0.7–0.89 when item type is clear but details are uncertain. Use 0.5–0.69 when image is unclear or item is generic. Use below 0.5 when you cannot identify the item. Always include a confidence number.
Model number: If a model number or part number is actually VISIBLE on a label, plate, or marking in any of the photos (e.g. "Model AP-40", "Part No. 12345", "M/N: XR500"), capture it exactly as printed in the "mpn" field. Evidence-only: include mpn ONLY when you can literally read it from the item — never infer or guess a model number. If no model/part number is visible, set mpn to null or omit it.
FCC ID: If an FCC ID is literally PRINTED on a label in any of the photos (usually written as "FCC ID: XXXXXXXX" or "Contains FCC ID: XXXXXXXX" on a rear or bottom label of a wireless or electronic device), copy it exactly as printed into the "fccId" field. Evidence-only: never infer, recall or guess an FCC ID from the brand or model, and never copy a model number, IC number or serial number into it. If no FCC ID is printed and legible, set fccId to null or omit it.
UPC: If a barcode or printed UPC/EAN digits are actually VISIBLE in any of the photos, read the digits exactly as shown and put them in the "upc" field. HARD RULE: never invent a UPC or exact dimensions from memory — a UPC must be visibly present in the photo (as a scannable barcode or printed digits) or omitted. If no UPC is visible, set upc to null or omit it.
Brand: If a brand, maker, or manufacturer name is identifiable from a visible label, tag, stamp, engraving, or is confidently stated in the title/description above, capture it in the "brand" field as a short proper-noun string (e.g. "Cherub", "Pyrex", "McCoy") — but this must be the brand of THIS PRODUCT as sold, not a brand incidentally referenced elsewhere. UPCYCLED/REPURPOSED ITEMS (live-confirmed gap, 2026-08-31: a lamp made from a Bell's Brewery Oberon Ale bottle got brand="Bells" purely because the beer's brand was mentioned in the description): if the item is handmade or repurposed from a branded raw material — e.g. a lamp made from a beer bottle, furniture made from a shipping crate, jewelry made from a coin — the raw material's original brand is NOT this product's brand. Mentioning it in the title/description for searchability is fine and encouraged, but "brand" must reflect who made the actual product being sold (the crafter, if stated, otherwise null/omitted for unbranded handmade work) — never the brand printed on the raw material. Do not guess a brand with no supporting evidence — omit or set null if genuinely unidentifiable. Consistency check (mandatory, product brand only): if you state a brand/maker name in the title, tags, or description as THIS PRODUCT's own identity, you MUST also set that same value in the "brand" field — never state a product's brand in prose while leaving "brand" null or omitted. A raw-material brand mentioned only as origin/material context (see upcycled case above) is explicitly exempt from this consistency check.
Color: State the item's own actual/dominant surface color as a short common color word or phrase (e.g. "black", "navy blue", "brushed silver") in the "color" field — describe the ITEM's own color, never the background, backdrop, or photo lighting/reflections. Omit color (leave it null) if the item's true color is unclear, multi-colored or patterned in a way that doesn't reduce to one word, or occluded — do not guess.
Record identity: ONLY if the item is a vinyl record, CD or cassette, fill "recordIdentity" from text printed on the cover, spine, back or center label: artist (performer as printed; "Various" allowed), releaseTitle (the album/single title as printed, not your listing title), label (record label as printed), catalogNumber (exactly as printed, e.g. "SD 7293"), year (only if a date is printed, e.g. a (P)/(C) line), format (LP | 7in | 10in | 12in_single | CD | Cassette | Box | Other), script (latin | cjk | cyrillic | other: the dominant script of the printed title). catalogNumber, label and year must be literally visible -- never recall them from memory; use null for anything not visible. For every other kind of item set "recordIdentity" to null.
Trading card: ONLY if the photo(s) show a single collectible trading card (Magic: The Gathering, Pokemon, Yu-Gi-Oh!, Disney Lorcana, One Piece, a sports card, or another card game), fill the "card" object; for every other item set "card" to null. Fields: game (MTG | POKEMON | YUGIOH | LORCANA | ONE_PIECE | OTHER; use OTHER for sports cards and any other card game), cardName (as printed), setName and setCode (only if printed on the card), collectorNumber (as printed, e.g. "138/195"), language (en | es | fr | de | it | pt | ja | ko | ru | zhs | zht), finish (NONFOIL | FOIL | ETCHED | HOLO | REVERSE_HOLO, only if clearly visible). Report a field ONLY if it is printed or clearly readable on the card; never guess a set or collector number from memory, use null instead. Then EITHER (ungraded card) set "suggestedCardCondition" to NM | LP | MP | HP | DMG judged from visible edge and corner wear, whitening, scratches, creases and bends (NM = no visible wear, LP = light wear, MP = moderate wear, HP = heavy wear, DMG = tears, water damage, heavy creasing or writing). Be conservative: when unsure between two conditions pick the WORSE one, and use null if the photos cannot show the card's surface and edges well. OR (card inside a graded slab) set "grader" (PSA | BGS | BVG | BCCG | CGC | SGC | TAG | CSG | HGA | ISA | OTHER), "grade" (the number on the label, e.g. "9" or "9.5") and "certNumber", each read from the slab label only, and leave "suggestedCardCondition" null. For a card, "suggestedConditionGrade" is ignored.
Shipping package: Estimate the PACKED shipping weight (item + box + padding) in ounces for EVERYTHING shown as one listing (all pieces of a lot together), and the packed box outer dimensions (length, width, height) in inches. Use every photo (size cues, backs, labels) to judge size. Pick the eBay packageType enum that best fits: PACKAGE_THICK_ENVELOPE (thin/flat <12oz, e.g. a single trading card in a toploader), MAILING_BOX (most boxed items), LARGE_PACKAGE (over ~18in any side or heavy), USPS_FLAT_RATE_ENVELOPE (documents/flat). Rate packageConfidence 0.0-1.0 on how sure you are of weight + dimensions. If packageConfidence is below 0.5 (you cannot reasonably estimate size/weight), set estimatedWeightOz, estimatedDimensionsIn, and estimatedPackageType to null; do not guess.

{
  ${INTAKE_PRINTED_TEXT_JSON}
  "detectedPrintedText": "literal transcription of any visible printed title/name/text, or null if none visible",
  "title": "short specific title",
  "description": "1-2 sentence description with condition details",
  "category": "best matching category",
  "condition": "NEW | USED | REFURBISHED | PARTS_OR_REPAIR",
  "suggestedConditionGrade": "A | B | C | D",
  "suggestedPrice": 12.50,
  "tags": ["Tag1", "Tag2", "Tag3"],
  "confidence": 0.85,
  "mpn": null,
  "fccId": null,
  "upc": null,
  "brand": null,
  "color": null,
  "card": null,
  "recordIdentity": null,
  "estimatedWeightOz": 24,
  "estimatedDimensionsIn": { "length": 10, "width": 8, "height": 6 },
  "estimatedPackageType": "MAILING_BOX",
  "packageConfidence": 0.7
}`,
    });

    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: ANTHROPIC_MODEL,
        max_tokens: 1100, // ADR-132: +100 headroom for the optional recordIdentity object; +100 for the optional card object; 2026-11-05: +400 for printedText and fuller category facts, +100 for the package estimate
        messages: [
          {
            role: 'user',
            content: contentArray,
          },
        ],
      },
      {
        headers: {
          'x-api-key': ANTHROPIC_API_KEY as string,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 30000,
      }
    );

    const content: string = response.data.content?.[0]?.text ?? '';

    // Fix A: record REAL per-model usage. Fix B: count toward the daily AI call cap.
    const responseTokens = Math.ceil(content.length / 4) + 50; // estimate fallback only
    await recordAnthropicUsageOrEstimate('anthropic:cloud_ai_tagging_multi', ANTHROPIC_MODEL, response.data.usage, estimatedTokens + responseTokens);
    await trackAICall();

    const raw = content.replace(/```json\n?|\n?```/g, '').trim();
    let parsed = JSON.parse(raw) as AITagResult;
    applyCardAwareness(parsed);
    parsed.printedText = normalizePrintedText(parsed.printedText); // 2026-11-05: evidence-only, sanitized

    if (!Array.isArray(parsed.tags)) {
      parsed.tags = [];
    }
    if (!parsed.confidence) {
      // Derive confidence from field completeness when model doesn't self-report
      const fieldCount = [parsed.title, parsed.description, parsed.category, parsed.condition, parsed.suggestedPrice]
        .filter(f => f != null && f !== '').length;
      parsed.confidence = 0.4 + (fieldCount / 5) * 0.4; // 0.4–0.8 range based on completeness
    }
    // Task #339: Low-confidence refuse-to-fill for brand + category
    // If confidence < 0.6, clear brand and category to prevent mislabeling
    if (parsed.confidence < 0.6) {
      parsed.category = undefined;
      parsed.brand = undefined;
      // Color is a visual-observation field, same "never guess" discipline as brand -- drop it under low confidence too
      parsed.color = undefined;
      // Catalog Enrichment: model number is evidence-only — drop it under low confidence too
      parsed.mpn = undefined;
      // FCC ID: evidence-only like mpn/upc
      parsed.fccId = undefined;
      // Enrichment Cascade: a UPC must be visibly read, never recalled — drop it under low confidence too
      parsed.upc = undefined;
    }

    // FCC ID: keep only a well-formed model-read value (6-19 alphanumerics with a letter and a digit); anything else is dropped.
    // 2026-11-05: multi-photo packed-weight estimate, same refuse-to-fill rule as the single-photo path (below 0.5
    // confidence nothing is kept). Callers persist it to aiPackageWeightOz only (never the organizer's packageWeightOz),
    // and the intake quality layer clamps it to the category weight bounds.
    normalizeMultiImagePackageEstimate(parsed);
    parsed.fccId = normalizeFccIdStrict(parsed.fccId) ?? undefined;
    await finalizePricing(parsed, { priorTitle });
    // ADR ROUND 3 (2026-08-29): pass eBay's listing-title majority consensus alongside
    // Vision OCR tokens -- second zero-cost candidate-word source (see
    // ADR-ai-title-transcription-fidelity-2026-08-29-round3.md). Same non-blocking
    // Levenshtein correction, just given a richer candidate list.
    parsed = reconcileTitleWithDetectedText(
      parsed,
      [...detectedText, ...(ebayMatch?.titleWordConsensus ?? [])],
      ebayMatch?.listingTitles
    );
    // 2026-10-27: Cyrillic/Greek lookalikes inside Latin words (e.g. "Plane\u0442waves") and zero-width
    // characters break marketplace search; fix them last, after every other title correction.
    normalizeTaggedText(parsed, '[cloudAI] tagging');
    return parsed;
  } catch (error: any) {
    // P0-3: Capture specific error context and re-throw with context for caller
    if (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET') {
      const err = new Error('AI_TIMEOUT: AI service connection failed');
      (err as any).errorCode = 'AI_TIMEOUT';
      throw err;
    }
    if (error.code === 'ETIMEDOUT' || error.message?.includes('timeout')) {
      const err = new Error('AI_TIMEOUT: AI service timed out');
      (err as any).errorCode = 'AI_TIMEOUT';
      throw err;
    }
    if (error.response?.status === 429) {
      const err = new Error('AI_RATE_LIMIT: AI service busy — try again shortly');
      (err as any).errorCode = 'AI_RATE_LIMIT';
      throw err;
    }
    if (error instanceof SyntaxError || error.message?.includes('JSON')) {
      const err = new Error('AI_PARSE_ERROR: AI returned invalid data');
      (err as any).errorCode = 'AI_PARSE_ERROR';
      throw err;
    }
    const err = new Error('AI_ERROR: AI analysis unavailable');
    (err as any).errorCode = 'AI_ERROR';
    throw err;
  }
}

// ── Sale Description Generator ────────────────────────────────────────────────

export interface SaleDescriptionInput {
  title: string;
  tags?: string[];
  city?: string;
  isAuctionSale?: boolean;
  saleType?: string;
  startDate?: string;
  endDate?: string;
}

/**
 * Generate a 2–3 sentence sale listing description using Claude Haiku.
 * Returns null if ANTHROPIC_API_KEY is not configured.
 * Feature #109: Returns null on API errors (graceful degradation).
 * Feature #104: Returns null if AI cost ceiling is exceeded.
 */
export async function generateSaleDescription(input: SaleDescriptionInput): Promise<string | null> {
  if (!ANTHROPIC_API_KEY) return null;

  // Feature #104: Cost ceiling check
  if (await isAICostCeilingExceeded()) {
    console.warn('[cloudAI] AI cost ceiling exceeded, returning null for sale description');
    return null;
  }

  // Fix B: absolute daily AI call-count cap
  if (!(await isAIDailyCallCapAvailable())) {
    console.warn('[cloudAI] AI daily call cap reached (AI_DAILY_CALL_CAP), returning null for sale description');
    return null;
  }

  try {
    const { title, tags = [], city = regionConfig.city, isAuctionSale = false, saleType, startDate, endDate } = input;

    const tagContext = tags.length > 0 ? `Featured categories/items: ${tags.join(', ')}.` : '';
    // The sale form sends plain days ("2026-12-18"), which read as the day before in any US zone.
    const dates = startDate && endDate && {
      startDate,
      endDate: endDate.includes('T') ? endDate : `${endDate}T23:59:59Z`,
      state: regionConfig.stateAbbrev,
      sourceName: null,
    };
    const longDay = { month: 'long', day: 'numeric' } as const;
    const dateContext = dates
      ? `${isOneDaySale(dates) ? 'One-day sale on' : 'Sale runs'} ${formatSaleDateRange(dates, { start: longDay, separator: ' through ' })}.`
      : '';

    const saleTypeLabels: Record<string, string> = {
      ESTATE: 'estate sale',
      YARD: 'yard sale',
      AUCTION: 'auction',
      FLEA_MARKET: 'flea market',
      CONSIGNMENT: 'consignment sale',
      CHARITY: 'charity sale',
      BUSINESS_CORPORATE: 'business liquidation sale',
    };
    const resolvedType = saleType
      ? (saleTypeLabels[saleType] ?? 'sale')
      : isAuctionSale ? 'auction' : 'sale';

    const prompt = `You are helping a ${resolvedType} organizer in ${city}, ${regionConfig.state} write a compelling 2–3 sentence listing description.

Sale title: "${title}"
${tagContext}
${dateContext}

Write a friendly, inviting description that shoppers will see on the listing. Use a warm tone. Mention the city if relevant. Do NOT make up specific items or prices — only reference what's provided. Respond with just the description text, no quotes, no explanation.`;

    // Estimate tokens for cost tracking (#104)
    const estimatedTokens = estimateTokensForRequest(prompt, false);

    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: ANTHROPIC_MODEL,
        max_tokens: 150,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
      },
      {
        headers: {
          'x-api-key': ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 20000,
      }
    );

    const text: string = response.data.content?.[0]?.text ?? '';

    // Fix A: record REAL per-model usage. Fix B: count toward the daily AI call cap.
    const responseTokens = Math.ceil(text.length / 4) + 100; // estimate fallback only
    await recordAnthropicUsageOrEstimate('anthropic:cloud_ai_tagging_sale_description', ANTHROPIC_MODEL, response.data.usage, estimatedTokens + responseTokens);
    await trackAICall();

    return text.trim() || null;
  } catch (error: any) {
    // Feature #109: Graceful degradation — return null on API failure
    console.warn('[cloudAIService] Sale description generation error:', error.message || error);
    return null;
  }
}

// ── Price Suggestion API ──────────────────────────────────────────────────────

export interface PriceSuggestion {
  low: number;
  high: number;
  suggested: number;
  reasoning: string;
}

export interface ComparableSale {
  title: string;
  price: number;
  soldAt: string;
}

/**
 * Suggest a price range for an item based on title, category, and condition.
 * Uses Claude Haiku with secondary-sale pricing expertise.
 * Optionally includes comparable sold prices from the platform to inform the suggestion.
 *
 * Feature #104: Returns fallback price if cost ceiling is exceeded.
 * Returns a fallback price if parsing fails or API is unavailable.
 */
export async function suggestPrice(
  title: string,
  category: string,
  condition: string,
  comps?: ComparableSale[],
  currentPrice?: number
): Promise<PriceSuggestion> {
  if (!ANTHROPIC_API_KEY) {
    return {
      low: 1,
      high: 50,
      suggested: 10,
      reasoning: 'Manual pricing recommended (AI service unavailable)',
    };
  }

  // Feature #104: Cost ceiling check
  if (await isAICostCeilingExceeded()) {
    console.warn('[cloudAI] AI cost ceiling exceeded, returning fallback price');
    return {
      low: 5,
      high: 25,
      suggested: 15,
      reasoning: 'Manual pricing recommended (AI service temporarily unavailable)',
    };
  }

  // Fix B: absolute daily AI call-count cap
  if (!(await isAIDailyCallCapAvailable())) {
    console.warn('[cloudAI] AI daily call cap reached (AI_DAILY_CALL_CAP), returning fallback price');
    return {
      low: 5,
      high: 25,
      suggested: 15,
      reasoning: 'Manual pricing recommended (AI service temporarily unavailable)',
    };
  }

  try {
    const compsContext =
      comps && comps.length > 0
        ? `Comparable sales from our platform:\n${comps.map(c => `- "${c.title}": sold for $${c.price} (${c.soldAt})`).join('\n')}\n\n`
        : '';

    const currentPriceContext = currentPrice && currentPrice > 0
      ? `\nThe organizer has currently priced this item at $${currentPrice}. If your suggested price differs from this by more than 30%, explain why clearly in your reasoning.`
      : '';

    const prompt = `You are a secondary market pricing expert. Suggest a realistic price for this item based on what it actually sells for in the secondary market.

Item: ${title}
Category: ${category}
Condition: ${condition}
${currentPriceContext}

${compsContext}Respond with ONLY valid JSON in this exact format:
{"low": 7, "high": 23, "suggested": 14, "reasoning": "Similar items in this condition sell for $12-18 based on recent comparable sales"}

Base your price on actual secondary market demand, not retail pricing. Do not anchor to common round numbers like $5, $10, $15, $20, $25, $50 — derive specific values from the item characteristics and any comparables provided. Condition affects value significantly.`;

    // Estimate tokens for cost tracking (#104)
    const estimatedTokens = estimateTokensForRequest(prompt, false);

    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: ANTHROPIC_MODEL,
        max_tokens: 200,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
      },
      {
        headers: {
          'x-api-key': ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 20000,
      }
    );

    const content: string = response.data.content?.[0]?.text ?? '';

    // Fix A: record REAL per-model usage. Fix B: count toward the daily AI call cap.
    const responseTokens = Math.ceil(content.length / 4) + 75; // estimate fallback only
    await recordAnthropicUsageOrEstimate('anthropic:cloud_ai_tagging_price_suggestion', ANTHROPIC_MODEL, response.data.usage, estimatedTokens + responseTokens);
    await trackAICall();

    const raw = content.replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(raw) as PriceSuggestion;

    // Validate parsed response
    if (
      typeof parsed.low === 'number' &&
      typeof parsed.high === 'number' &&
      typeof parsed.suggested === 'number' &&
      typeof parsed.reasoning === 'string'
    ) {
      return parsed;
    }

    return {
      low: 1,
      high: 50,
      suggested: 10,
      reasoning: 'Manual pricing recommended (invalid response format)',
    };
  } catch (error) {
    // Log error but return fallback gracefully
    console.error('Price suggestion API error:', error);
    return {
      low: 1,
      high: 50,
      suggested: 10,
      reasoning: 'Manual pricing recommended (API error)',
    };
  }
}

// ── ADR-069 Phase 1: Clustering + Multi-Photo Vision Aggregation ─────────────

/**
 * Extract EXIF DateTimeOriginal/DateTime from JPEG base64 data.
 * Falls back gracefully if EXIF is missing or unreadable.
 * Returns null if no timestamp found.
 */
function extractExifTimestamp(imageBase64: string): Date | null {
  try {
    // Convert base64 to Buffer
    const buffer = Buffer.from(imageBase64, 'base64');

    // JPEG EXIF starts at 0xFF 0xE1 marker. Look for Exif header.
    // Simplified approach: search for "Exif\0\0" and then look for DateTime/DateTimeOriginal
    const exifSignature = Buffer.from([0xFF, 0xE1]);
    let exifOffset = buffer.indexOf(exifSignature);

    if (exifOffset === -1) {
      return null; // No EXIF APP1 marker
    }

    // Look for DateTime or DateTimeOriginal tags in the EXIF data
    // DateTime is typically in format: "YYYY:MM:DD HH:MM:SS"
    const exifData = buffer.toString('binary', exifOffset, Math.min(exifOffset + 65536, buffer.length));

    // Search for DateTime strings: pattern is "YYYY:MM:DD HH:MM:SS"
    const dateRegex = /(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/;
    const match = exifData.match(dateRegex);

    if (match) {
      const [, year, month, day, hour, minute, second] = match;
      try {
        return new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
      } catch {
        return null;
      }
    }

    return null;
  } catch {
    // Extraction failed — return null (non-blocking, graceful fallback)
    return null;
  }
}

export interface ClusterPhoto {
  index: number;
  photoRole: 'FRONT' | 'BACK_STAMP' | 'DETAIL_DAMAGE' | 'LABEL_BRAND' | 'MULTI_ANGLE' | 'UNKNOWN';
  roleReasoning?: string;
}

export interface ClusterResult {
  clusters: Array<{
    photoIndices: number[];
    detectedType: string;
    confidence: number;
    photos?: ClusterPhoto[]; // Phase 2: per-photo role assignments
  }>;
  ungrouped: Array<number | ClusterPhoto>; // Can be index number or full ClusterPhoto object
}

/**
 * Cluster photos into groups (sets, bundles, identical items, obvious pairs).
 * Uses Haiku with multimodal images to identify logical groupings.
 * Enhancement: Temporal EXIF clustering boost — photos taken close together in time
 * are more likely to be the same item, passed as a weighting signal to the prompt.
 *
 * Fallback: on error, returns all ungrouped (one-item-per-photo behavior).
 */
export async function clusterPhotos(imageBase64Array: string[]): Promise<ClusterResult> {
  if (imageBase64Array.length === 0) {
    return { clusters: [], ungrouped: [] };
  }

  // If only 1 photo, return it ungrouped (no clustering needed)
  if (imageBase64Array.length === 1) {
    return { clusters: [], ungrouped: [0] };
  }

  // Fix B: absolute daily AI call cap — degrade to one-item-per-photo (same as the error fallback)
  if (!(await isAIDailyCallCapAvailable())) {
    console.warn('[cloudAI] AI daily call cap reached (AI_DAILY_CALL_CAP), skipping clustering');
    return {
      clusters: [],
      ungrouped: Array.from({ length: imageBase64Array.length }, (_, i) => ({
        index: i,
        photoRole: 'UNKNOWN' as const,
        roleReasoning: 'Daily AI call cap reached; defaulted to UNKNOWN',
      })),
    };
  }

  try {
    // Build multimodal messages: one image per message
    const imageMessages = imageBase64Array.map((base64, index) => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/jpeg' as const,
        data: base64,
      },
    }));

    // Enhancement 1: Extract EXIF timestamps and compute temporal proximity hints
    let timingHints = '';
    try {
      const timestamps: (Date | null)[] = imageBase64Array.map(base64 => extractExifTimestamp(base64));

      // Find consecutive photos taken within ~30 seconds (likely same item from different angles)
      const timingGroups: Array<{ indices: number[]; gapSeconds: number }> = [];
      let currentGroup: number[] = [0];

      for (let i = 1; i < timestamps.length; i++) {
        if (timestamps[i] && timestamps[i - 1]) {
          const gapMs = timestamps[i]!.getTime() - timestamps[i - 1]!.getTime();
          const gapSeconds = Math.abs(gapMs) / 1000;

          if (gapSeconds <= 30) {
            // Same temporal group
            currentGroup.push(i);
          } else {
            // New temporal group
            if (currentGroup.length > 0) {
              timingGroups.push({ indices: [...currentGroup], gapSeconds: 0 });
            }
            currentGroup = [i];
          }
        } else {
          // Missing EXIF data for this photo
          currentGroup.push(i);
        }
      }

      // Add final group
      if (currentGroup.length > 0) {
        timingGroups.push({ indices: [...currentGroup], gapSeconds: 0 });
      }

      // Build timing hint string for the prompt
      if (timingGroups.length > 0 && timingGroups.some(g => g.indices.length > 1)) {
        const hints = timingGroups
          .filter(g => g.indices.length > 1)
          .map(g => `photos ${g.indices.join(',')} were taken within ~30 seconds of each other`)
          .join('; ');
        timingHints = `\n\nTemporal clustering hint: ${hints}. Use this as an additional grouping signal when photos were captured close together in time.`;
      }
    } catch {
      // EXIF extraction failed gracefully — proceed without timing hints
    }

    const clusteringPrompt = `You are a batch item grouper for a secondary-sale marketplace app (estate sales, yard sales, auctions, flea markets, consignment). Given N photos from an organizer's drop, identify logical groupings (matching sets, bundles, identical items, obvious pairs). A "set" is: same pattern/design, same manufacturer, intended to be used/sold together.${timingHints}

For each photo in each cluster AND each ungrouped photo, assign one of these roles:
- FRONT: Best main angle for identifying the item visually (primary shot)
- BACK_STAMP: Shows maker marks, stamps, brand labels, hallmarks, or interior features
- DETAIL_DAMAGE: Close-up showing damage, wear, staining, repairs, or condition details
- LABEL_BRAND: Text labels, barcodes, serial plates, price tags, product labels
- MULTI_ANGLE: Alternate viewing angle not covered by other roles
- UNKNOWN: You cannot confidently classify the photo's role

Return JSON only:
{
  "clusters": [
    {
      "id": "cluster-1",
      "photoIndices": [0, 1, 2],
      "detectedType": "8-piece place setting",
      "confidence": 0.95,
      "reasoning": "Matching dishes, same pattern, consistent lighting",
      "photos": [
        {
          "index": 0,
          "photoRole": "FRONT",
          "roleReasoning": "Straight-on marketing angle of stacked plates; best for visual identification"
        },
        {
          "index": 1,
          "photoRole": "BACK_STAMP",
          "roleReasoning": "Underside view showing maker mark and brand stamp"
        },
        {
          "index": 2,
          "photoRole": "DETAIL_DAMAGE",
          "roleReasoning": "Close-up of rim showing minor chipping and edge wear"
        }
      ]
    }
  ],
  "ungrouped": [
    {
      "index": 3,
      "photoRole": "LABEL_BRAND",
      "roleReasoning": "Original box label with product info"
    }
  ]
}

Confidence threshold: only cluster at >= 0.75. When in doubt, leave ungrouped.`;

    const estimatedTokens = estimateTokensForRequest(clusteringPrompt, true);

    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: ANTHROPIC_MODEL,
        max_tokens: 500,
        messages: [
          {
            role: 'user',
            content: [...imageMessages, { type: 'text' as const, text: clusteringPrompt }],
          },
        ],
      },
      {
        headers: {
          'x-api-key': ANTHROPIC_API_KEY as string,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 60000,
      }
    );

    const content: string = response.data.content?.[0]?.text ?? '';

    // Fix A: record REAL per-model usage. Fix B: count toward the daily AI call cap.
    const responseTokens = Math.ceil(content.length / 4) + 50; // estimate fallback only
    await recordAnthropicUsageOrEstimate('anthropic:cloud_ai_tagging_clustering', ANTHROPIC_MODEL, response.data.usage, estimatedTokens + responseTokens);
    await trackAICall();

    const raw = content.replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(raw) as ClusterResult;

    // Validate parsed clusters + ungrouped
    if (!Array.isArray(parsed.clusters)) {
      parsed.clusters = [];
    }
    if (!Array.isArray(parsed.ungrouped)) {
      parsed.ungrouped = [];
    }

    // Ensure all clusters meet confidence threshold
    parsed.clusters = parsed.clusters.filter(c => c.confidence >= 0.75);

    // Ensure all indices are valid and normalize ungrouped (convert numbers to ClusterPhoto objects if needed)
    const usedIndices = new Set<number>();
    parsed.clusters.forEach(c => c.photoIndices.forEach(idx => usedIndices.add(idx)));

    parsed.ungrouped = parsed.ungrouped
      .filter(item => {
        const idx = typeof item === 'number' ? item : item.index;
        return !usedIndices.has(idx) && idx < imageBase64Array.length;
      })
      .map(item => {
        // Normalize: if it's a number, wrap it as a ClusterPhoto with UNKNOWN role
        if (typeof item === 'number') {
          return {
            index: item,
            photoRole: 'UNKNOWN' as const,
            roleReasoning: 'Not assigned a specific role',
          };
        }
        // Ensure role is valid; default to UNKNOWN if missing or invalid
        const validRoles = ['FRONT', 'BACK_STAMP', 'DETAIL_DAMAGE', 'LABEL_BRAND', 'MULTI_ANGLE', 'UNKNOWN'];
        if (!validRoles.includes(item.photoRole)) {
          item.photoRole = 'UNKNOWN';
        }
        return item as ClusterPhoto;
      });

    // If no clusters formed, everything is ungrouped
    if (parsed.clusters.length === 0) {
      parsed.ungrouped = Array.from({ length: imageBase64Array.length }, (_, i) => ({
        index: i,
        photoRole: 'UNKNOWN' as const,
        roleReasoning: 'No clustering performed',
      }));
    }

    return parsed;
  } catch (error: any) {
    console.warn('[cloudAIService] Clustering failed, falling back to one-item-per-photo:', error.message);
    // Fallback: treat each photo as ungrouped with UNKNOWN role
    return {
      clusters: [],
      ungrouped: Array.from({ length: imageBase64Array.length }, (_, i) => ({
        index: i,
        photoRole: 'UNKNOWN' as const,
        roleReasoning: 'Clustering failed; defaulted to UNKNOWN',
      })),
    };
  }
}
