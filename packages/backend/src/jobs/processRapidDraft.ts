import { prisma } from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { analyzeItemImage, analyzeItemImages, suggestPrice, AITagResult } from '../services/cloudAIService';
import { applyCharmPricing } from '../utils/charmPricing';
import { isRelevantComp } from '../utils/compRelevance';
import { checkAITagLimit } from '../lib/tierEnforcement';
import { checkAiTagQuota, reserveAiTags, refundAiTags } from '../lib/aiTagsQuotaTracker'; // shared monthly Smart-tag counter (same one analyze-photo / batch-analyze use); atomic reserve-then-refund
import { TIER_LIMITS, SubscriptionTier } from '../constants/tierLimits';
import { isSafeFetchUrl, SAFE_FETCH_AXIOS_OPTIONS } from '../utils/safeFetchUrl'; // SSRF guard for stored photoUrls
import { composeDescription } from '../services/descriptionMerger'; // Item Description Authoring Contract (2026-05-12)
import { suggestCategories } from '../services/ebayTaxonomyService';
import { getEbayAccessToken, computeEffectivePackageWeight } from '../controllers/ebayController';
import { decodeBarcodeFromImage } from '../services/serverBarcodeDecoder';
import { lookupByBarcode } from '../services/ebayCatalogLookup';
import { enrichItem, planEnrichmentApply } from '../services/productEnrichment';
import { runGroundedIdentityAsync } from '../services/groundedIdentityService';
import axios from 'axios';
import { isAnthropicCreditError, alertAnthropicCreditExhausted } from '../lib/anthropicError';
import { mergeAiRecordIdentity } from '../services/marketplace/recordIdentity'; // ADR-132
import { applyAiCardResult, withPreservedCardSuggestion, AiCardDb } from '../services/cardAiSuggestion'; // card-aware tagging (same Haiku call, no extra API call)
import { classifyEbayShipping } from '../utils/ebayShippingClassifier'; // P0 fix: ebayShippingClassification was never written anywhere
import { persistShadowPricing } from '../services/shadowPricingStore'; // shadow mode: second (market) price kept beside the model price
import { withIntakeReview, storedWeightNote, appendIntakeNotes, readIntakeReview } from '../services/intakeReview'; // 2026-11-05 intake review notes (catalogSuggestions.intakeReview)

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://host.docker.internal:11434';
const OLLAMA_VISION_MODEL = process.env.OLLAMA_VISION_MODEL || 'qwen3-vl:4b';

/**
 * Organizer.subscriptionTier is the entitlement truth (decisions D1/D2: PRO/TEAMS continues until the
 * subscription actually ends; no lapse-flag downgrade). Unknown values degrade to SIMPLE.
 */
function tierOf(rawTier: unknown): SubscriptionTier {
  return typeof rawTier === 'string' && Object.prototype.hasOwnProperty.call(TIER_LIMITS, rawTier)
    ? (rawTier as SubscriptionTier)
    : 'SIMPLE';
}

/**
 * Ollama fallback for Rapidfire — mirrors the analyze-photo Ollama path in
 * uploadController. Used when the cloud AI chain (Vision -> Claude Haiku) THROWS
 * (e.g. Anthropic out of credit, HTTP 400). Returns an AITagResult on success, or
 * null if Ollama also fails — so a Rapidfire item lands in PENDING_REVIEW with real
 * tags instead of silently stalling in DRAFT. Fully self-contained / non-throwing.
 */
async function analyzeWithOllamaFallback(buffer: Buffer): Promise<AITagResult | null> {
  try {
    const base64Image = buffer.toString('base64');
    const prompt = `You are a secondary-sale pricing assistant (estate sales, yard sales, auctions, flea markets, consignment). Look at this image and respond with ONLY valid JSON (no markdown, no explanation) in this exact format:
{
  "title": "short descriptive item title",
  "description": "1-2 sentence description mentioning condition and notable features",
  "category": "one of: Furniture, Electronics, Clothing, Books, Kitchenware, Tools, Art, Jewelry, Toys, Sports, Collectibles, Other",
  "condition": "one of: NEW, USED, REFURBISHED, PARTS_OR_REPAIR",
  "suggestedPrice": 12.50
}`;
    const response = await axios.post(
      `${OLLAMA_URL}/api/generate`,
      { model: OLLAMA_VISION_MODEL, prompt, images: [base64Image], stream: false },
      { timeout: 30000 }
    );
    const raw = (response.data?.response ?? '').replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(raw) as {
      title?: string;
      description?: string;
      category?: string;
      condition?: string;
      suggestedPrice?: number;
    };
    if (!parsed || !parsed.title) return null;
    return {
      title: parsed.title,
      description: parsed.description ?? '',
      category: parsed.category,
      condition: parsed.condition ?? 'USED',
      suggestedPrice: typeof parsed.suggestedPrice === 'number' ? parsed.suggestedPrice : 0,
      tags: [],
    };
  } catch (ollamaErr: any) {
    console.error('[rapidfire] Ollama fallback failed:', ollamaErr?.message ?? ollamaErr);
    return null;
  }
}

/**
 * processRapidDraft — Background job for Rapidfire Mode Phase 2A
 *
 * Processes a DRAFT Item created by /api/upload/rapidfire endpoint.
 * Steps:
 * 1. Fetch item from DB (verify it exists and draftStatus = 'DRAFT')
 * 2. If image data is stored: fetch image from Cloudinary URL
 * 3. Call Vision → Haiku AI tagging chain (via cloudAIService)
 * 4. On success: update Item with AI tags, set draftStatus = 'PENDING_REVIEW'
 * 5. On failure: log error to aiErrorLog, keep draftStatus = 'DRAFT'
 *
 * Non-throwing wrapper ensures background job failures don't crash the app.
 */

export async function processRapidDraft(itemId: string): Promise<void> {
  try {
    // Fetch the item
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      include: {
        sale: {
          select: {
            id: true,
            organizer: { select: { userId: true } }
          }
        }
      }
    });

    if (!item) {
      console.warn(`[rapidfire] Item ${itemId} not found`);
      return;
    }

    if (item.draftStatus !== 'DRAFT') {
      console.warn(`[rapidfire] Item ${itemId} is not in DRAFT status (current: ${item.draftStatus})`);
      return;
    }

    // Check if image data is available — if no photos, skip AI processing
    if (!item.photoUrls || item.photoUrls.length === 0) {
      console.log(`[rapidfire] Item ${itemId} has no photos; marking PENDING_REVIEW without AI`);
      await prisma.item.update({
        where: { id: itemId },
        data: { draftStatus: 'PENDING_REVIEW' }
      });
      return;
    }

    // Feature #75: Check AI tag limit before processing
    const organizer = await prisma.organizer.findUnique({
      where: { userId: item.sale!.organizer.userId },
      select: { id: true, subscriptionTier: true }
    });

    if (organizer) {
      // saleId: a paid $9.99 a-la-carte sale has its own 500 auto tags (lib/saleProFeatures.ts), so these checks and the
      // reservation below look at that sale's allowance as well as the monthly one. Other sales: monthly only.
      const aiTagLimit = await checkAITagLimit(organizer.id, tierOf(organizer.subscriptionTier), item.sale?.id ?? null);
      if (aiTagLimit.isOverLimit) {
        // AI tag limit reached — skip AI analysis and mark as PENDING_REVIEW without tags
        console.log(`[rapidfire] AI tag limit reached for item ${itemId}. Organizer ${organizer.id} has used ${aiTagLimit.tagCount}/${aiTagLimit.limit} tags this month.`);
        await prisma.item.update({
          where: { id: itemId },
          data: { draftStatus: 'PENDING_REVIEW' }
        });
        return;
      }

      // Shared monthly Smart-tag counter (2026-09-29): the check above counts tagged items; this is the
      // same counter analyze-photo, rapid-batch, batch-analyze and re-analyze meter against, so a
      // rapidfire session cannot bypass the tier quota. This is only a cheap read-only pre-check so an
      // exhausted organizer skips the photo downloads; the binding decision is the atomic
      // reserveAiTags() right before the paid call below. Exhausted quota degrades gracefully: no paid
      // call, item still lands in PENDING_REVIEW for manual entry. A read error here is not fatal
      // (the reservation below fails closed).
      try {
        const quota = await checkAiTagQuota(organizer.id, tierOf(organizer.subscriptionTier), item.sale?.id ?? null);
        if (quota.exceeded) {
          console.log(`[rapidfire] Smart-tag quota exhausted for item ${itemId} (${quota.used}/${quota.limit}); marking PENDING_REVIEW without AI`);
          await prisma.item.update({
            where: { id: itemId },
            data: { draftStatus: 'PENDING_REVIEW' }
          });
          return;
        }
      } catch (quotaErr) {
        console.warn(`[rapidfire] Smart-tag quota lookup failed for item ${itemId}; continuing:`, quotaErr instanceof Error ? quotaErr.message : quotaErr);
      }
    }

    // AI tagging: Download ALL photos and analyze them together
    // Multiple angles help with brand identification, condition grading, and feature detection
    try {
      const axios = (await import('axios')).default;

      // Download all photos as buffers
      const photoBuffers: Buffer[] = [];
      const mimeTypes: string[] = [];

      for (const photoUrl of item.photoUrls) {
        try {
          // SSRF guard: stored photoUrls can come from imports, so only fetch https Cloudinary
          // (or SAFE_FETCH_ALLOWED_HOSTS) URLs and never follow redirects to another host.
          if (!isSafeFetchUrl(photoUrl)) {
            console.warn(`[rapidfire] Skipping photo with disallowed host for item ${itemId}`);
            continue;
          }
          const response = await axios.get(photoUrl, { responseType: 'arraybuffer', ...SAFE_FETCH_AXIOS_OPTIONS });
          const photoBuffer = Buffer.from(response.data);
          photoBuffers.push(photoBuffer);

          // Determine MIME type from URL or default to image/jpeg
          const mimeType = photoUrl.includes('.png') ? 'image/png' : 'image/jpeg';
          mimeTypes.push(mimeType);
        } catch (downloadError) {
          console.warn(`[rapidfire] Failed to download photo ${photoUrl}:`, downloadError);
          // Skip this photo and continue with others
        }
      }

      if (photoBuffers.length === 0) {
        console.log(`[rapidfire] Item ${itemId} had no downloadable photos; marking PENDING_REVIEW without AI`);
        await prisma.item.update({
          where: { id: itemId },
          data: { draftStatus: 'PENDING_REVIEW' }
        });
        return;
      }

      // Organizer-intent gate: skip full Vision + Haiku pipeline when all core fields
      // are already populated by the organizer. This avoids a needless Vision API call
      // (and its associated cost) when there is nothing for AI to contribute.
      const userEditedFields = item.userEditedFields ?? [];
      const coreFields = ['title', 'category', 'condition', 'price', 'brand'] as const;
      const allOrganizerFilled = coreFields.every(field => {
        if (userEditedFields.includes(field)) return true;
        const val = (item as any)[field];
        return val !== null && val !== undefined && val !== '';
      });
      if (allOrganizerFilled) {
        console.log(`[processRapidDraft] Skipping AI pipeline for item ${itemId} — all core organizer fields pre-set`);
        await prisma.item.update({
          where: { id: itemId },
          data: { draftStatus: 'PENDING_REVIEW' }
        });
        return;
      }

      // ATOMIC reserve-then-refund (2026-09-29): reserve one Smart tag right before the paid call so
      // parallel jobs cannot all pass the check and overspend. Refunded below when no tags result.
      // Capture is never blocked by exhausted quota: the item is already created, we only skip the paid
      // call and advance it to PENDING_REVIEW for manual entry. Fails closed if the organizer or the
      // counter cannot be resolved (never spend unmetered).
      let tagReserved = false;
      let tagReservation: { bucket?: 'SALE' | 'MONTHLY'; saleId?: string | null } | null = null;
      if (!organizer) {
        console.warn(`[rapidfire] No organizer resolved for item ${itemId}; skipping paid AI, marking PENDING_REVIEW`);
        await prisma.item.update({ where: { id: itemId }, data: { draftStatus: 'PENDING_REVIEW' } });
        return;
      }
      try {
        const reservation = await reserveAiTags(organizer.id, tierOf(organizer.subscriptionTier), 1, item.sale?.id ?? null);
        if (!reservation.ok) {
          console.log(`[rapidfire] Smart-tag quota exhausted at reservation for item ${itemId}; marking PENDING_REVIEW without AI`);
          await prisma.item.update({ where: { id: itemId }, data: { draftStatus: 'PENDING_REVIEW' } });
          return;
        }
        tagReserved = true;
        tagReservation = reservation;
      } catch (reserveErr) {
        console.warn(`[rapidfire] Smart-tag reservation failed for item ${itemId}; skipping paid AI:`, reserveErr instanceof Error ? reserveErr.message : reserveErr);
        await prisma.item.update({ where: { id: itemId }, data: { draftStatus: 'PENDING_REVIEW' } });
        return;
      }
      const refundReservedTag = async (): Promise<void> => {
        if (!tagReserved) return;
        tagReserved = false;
        try {
          await refundAiTags(organizer.id, 1, tagReservation);
        } catch (refundErr) {
          console.warn(`[rapidfire] refundAiTags failed for item ${itemId}:`, refundErr instanceof Error ? refundErr.message : refundErr);
        }
      };

      // Call Vision → Haiku chain with all photos (or single if only one available)
      let aiResult: AITagResult | null;
      let aiUnavailableError: any = null;
      // 2026-11-05 intake quality layer: the verify pass never changes an organizer-edited field, and the weight
      // estimate is left alone when the organizer set or confirmed the package weight.
      const intakeOptions = {
        userEditedFields: userEditedFields,
        organizerWeightSet: item.packageConfirmedByOrganizer === true || userEditedFields.includes('packageWeightOz'),
        logLabel: `rapidfire item=${itemId}`,
      };
      try {
        aiResult = photoBuffers.length === 1
          ? await analyzeItemImage(photoBuffers[0], mimeTypes[0], undefined, intakeOptions)
          : await analyzeItemImages(photoBuffers, mimeTypes, undefined, undefined, intakeOptions);
      } catch (cloudErr: any) {
        // Cloud AI (Vision → Claude Haiku) threw — e.g. Anthropic out of credit (HTTP 400).
        // Mirror the upload paths' Ollama fallback so Rapidfire items don't stall in DRAFT.
        if (isAnthropicCreditError(cloudErr)) {
          await alertAnthropicCreditExhausted('rapidfire');
        }
        console.error(`[rapidfire] Cloud AI failed for item ${itemId}, attempting Ollama fallback:`, cloudErr?.message ?? cloudErr);
        aiResult = await analyzeWithOllamaFallback(photoBuffers[0]);
        if (!aiResult) {
          // Both cloud AI and Ollama failed. Do NOT rethrow — rethrowing propagates to the
          // outer aiError handler which leaves the item stranded in DRAFT (thumbnail spins
          // forever). Capture the diagnostic and fall through to the graceful PENDING_REVIEW
          // path below so the item becomes manually reviewable instead of stuck.
          aiUnavailableError = cloudErr;
        }
      }

      if (!aiResult) {
        await refundReservedTag(); // nothing was produced: hand the reserved Smart tag back
        // Cloud AI (and Ollama fallback) unavailable — advance to PENDING_REVIEW for manual entry.
        // Persist a diagnostic aiErrorLog entry (so ops can see AI was unavailable) in the SAME
        // update that sets PENDING_REVIEW — never leave the item in DRAFT.
        console.log(`[rapidfire] Cloud AI unavailable for item ${itemId}; marking PENDING_REVIEW`);
        const pendingReviewData: Record<string, unknown> = { draftStatus: 'PENDING_REVIEW' };
        if (aiUnavailableError) {
          const errorMessage = aiUnavailableError instanceof Error ? aiUnavailableError.message : String(aiUnavailableError);
          const currentErrors = Array.isArray(item.aiErrorLog) ? item.aiErrorLog : [];
          pendingReviewData.aiErrorLog = [...currentErrors, { error: errorMessage, timestamp: Date.now() }];
        }
        await prisma.item.update({
          where: { id: itemId },
          data: pendingReviewData,
        });
        return;
      }

      // The Smart tag reserved before the paid call stays counted on success (no separate increment).

      // #319/#325/#328: Backfill Photo.orderIndex from Vision quality scores (fire-and-forget)
      // analyzeItemImages() returns photoOrderIndices sorted by Vision label confidence.
      // Write orderIndex + isPrimary to Photo rows so #325 Best-Photo-First sorting is persisted.
      if (aiResult.photoOrderIndices && aiResult.photoOrderIndices.length > 0) {
        const orderIndices: number[] = aiResult.photoOrderIndices;
        Promise.all(
          orderIndices.map((origPhotoIdx, sortedPosition) => {
            const photoUrl = item.photoUrls[origPhotoIdx];
            if (!photoUrl) return Promise.resolve();
            return prisma.photo.updateMany({
              where: { itemId, url: photoUrl },
              data: {
                orderIndex: sortedPosition,
                isPrimary: sortedPosition === 0,
              },
            });
          })
        ).catch(err => console.warn(`[Photo sync] orderIndex backfill failed for item ${itemId}:`, err));
      }

      // Comp-based price refinement: use detected category to fetch recent sold comps
      // and override the raw AI price with a market-grounded suggestion
      let refinedPrice = aiResult.suggestedPrice;
      // A real comp-backed engine price (finalizePricing priceSource 'engine') must never be clobbered by a
      // category-only average of unrelated sold items (Sweet Maya LP incident, 2026-10-05).
      if (aiResult.priceSource === 'engine') {
        console.log(`[pricing] refinement skipped item=${itemId} source=engine price=${refinedPrice}`);
      } else if (aiResult.category) {
        try {
          const recentComps = await prisma.item.findMany({
            where: {
              category: { equals: aiResult.category, mode: 'insensitive' },
              status: 'SOLD',
              price: { not: null, gt: 0 },
            },
            orderBy: { updatedAt: 'desc' },
            take: 5,
            select: { title: true, price: true, updatedAt: true },
          });

          // Only count comps whose title shares meaningful tokens with the new item's title or artist.
          const relevantComps = recentComps.filter((c: { title: string }) =>
            isRelevantComp(c.title, aiResult.title, aiResult.recordIdentity?.artist ?? aiResult.brand)
          );
          console.log(`[pricing] refinement item=${itemId} candidateComps=${recentComps.length} qualifiedComps=${relevantComps.length}`);

          if (relevantComps.length >= 2) {
            const compData = relevantComps.map((c: { title: string; price: number | null; updatedAt: Date }) => ({
              title: c.title,
              price: c.price!,
              soldAt: c.updatedAt.toISOString().split('T')[0],
            }));
            const priceSuggestion = await suggestPrice(
              aiResult.title,
              aiResult.category,
              aiResult.condition,
              compData
            );
            // Charm-price the comp-refined suggestion -- suggestPrice() returns a raw
            // Haiku number with no .49/.99 rounding (unlike finalizePricing()'s AI-guess
            // path), so without this the refined price silently overwrote an already
            // charm-priced aiResult.suggestedPrice with a flat whole-dollar amount whenever
            // >=2 same-category SOLD comps existed (Patrick live report, 2026-09-09: every
            // record in a Music-category rapidfire batch landed flat because his own prior
            // sold vinyl comps triggered this branch every time).
            refinedPrice = applyCharmPricing(priceSuggestion.suggested);
            console.log(`[pricing] refinement item=${itemId} source=comp-refinement rawSuggested=${priceSuggestion.suggested} written=${refinedPrice} previous=${aiResult.suggestedPrice}`);
          } else {
            console.log(`[pricing] refinement item=${itemId} source=${aiResult.priceSource ?? 'ai-guess'} kept=${refinedPrice} (fewer than 2 relevant comps)`);
          }
        } catch (priceErr) {
          // Price refinement is best-effort — fall back to raw AI price on error
          console.warn(`[rapidfire] Price refinement failed for item ${itemId}:`, priceErr);
        }
      }

      // Success: Update item with AI tags and set to PENDING_REVIEW
      // D-006: Respect organizer-edited fields — do NOT overwrite fields in userEditedFields array
      // S624 Camera Debounce Race Fix: Use optimistic lock to detect if organizer edited while AI was processing
      const userEdited = item.userEditedFields || [];
      const snapshotUpdatedAt = item.updatedAt;

      // Description: append-if-novel via composeDescription (architect contract 2026-05-12)
      // No userEditedFields gate — composeDescription with 'AUTO' handles merge safely:
      // voice content (above sentinel) is never touched; AI appends below sentinel only.
      const composedDescription = aiResult.description
        ? composeDescription(item.description, aiResult.description, 'AUTO').description
        : item.description;

      // eBay category auto-fill: non-blocking enrichment. Skip if organizer already set
      // ebayCategoryId OR if eBay API fails. Uses the AI title as the query.
      let ebayCategoryId: string | undefined;
      let ebayCategoryName: string | undefined;
      if (!userEdited.includes('ebayCategoryId') && !item.ebayCategoryId && aiResult.title) {
        try {
          const token = await getEbayAccessToken();
          if (token) {
            const suggestions = await suggestCategories(token, aiResult.title);
            if (suggestions.length > 0) {
              ebayCategoryId = suggestions[0].categoryId;
              ebayCategoryName = suggestions[0].categoryName;
            }
          }
        } catch (ebayErr) {
          console.warn(`[rapidfire] eBay category suggestion failed for item ${itemId}:`, ebayErr);
        }
      }

      // Barcode auto-detection: scan all photo buffers for a visible barcode.
      // Fires AFTER AI tagging. Non-blocking — any error or timeout = silent skip.
      // Barcode enrichment overrides AI title-based eBay category (stronger signal).
      let barcodeEnrichment: import('../services/ebayCatalogLookup').EbayCatalogResult | null = null;
      let rapidDecodedBarcode: { code: string; type?: string } | undefined = undefined;
      for (const photoBuffer of photoBuffers) {
        try {
          const detected = await decodeBarcodeFromImage(photoBuffer);
          if (detected) {
            console.log(`[rapidfire] Barcode detected for item ${itemId}: ${detected.code} (${detected.codeType})`);
            if (!rapidDecodedBarcode) rapidDecodedBarcode = { code: detected.code, type: detected.codeType };
            barcodeEnrichment = await lookupByBarcode(detected.code, detected.codeType);
            if (barcodeEnrichment) {
              console.log(`[rapidfire] Barcode enrichment found for item ${itemId}: "${barcodeEnrichment.title}"`);
              break; // First hit wins
            }
          }
        } catch {
          // Non-blocking — barcode decode failure must never interrupt AI pipeline
        }
      }

      // Catalog enrichment (ADR 2026-06-14): non-barcode fallback using AI title +
      // brand + visible model number. HIGH (>=0.85) auto-fills empty fields; lower
      // confidence is stored under catalogSuggestions for one-click accept in the edit UI.
      let rapidCatalogApply: Record<string, any> = {};
      let rapidCatalogSuggestion: any = undefined;
      try {
        const { merged } = await enrichItem(
          {
            title: aiResult.title || item.title,
            brand: item.brand ?? aiResult.brand ?? null,
            mpn: item.mpn ?? aiResult.mpn ?? null,
            // FIX (2026-09-03): was missing the aiResult.upc fallback that brand/mpn already
            // have -- Haiku's own freshly-read UPC (evidence-only, never invented per its own
            // prompt) never reached the enrichment cascade on this ingestion path either.
            upc: item.upc ?? aiResult.upc ?? null,
            ean: item.ean ?? null,
            isbn: item.isbn ?? null,
            tags: aiResult.tags ?? null,
          },
          { decodedBarcode: rapidDecodedBarcode, aiResult, organizerId: item.organizerId, categoryHint: { id: item.ebayCategoryId ?? ebayCategoryId ?? null, name: item.ebayCategoryName ?? ebayCategoryName ?? null } },
        );
        const plan = planEnrichmentApply(merged, {
          brand: item.brand ?? null,
          mpn: item.mpn ?? null,
          upc: item.upc ?? null,
          ean: item.ean ?? null,
          isbn: item.isbn ?? null,
          fccId: item.fccId ?? null, // FCC ID: organizer-set value wins (also gated by userEditedFields)
          ebayEpid: item.ebayEpid ?? null,
          ebayCategoryId: item.ebayCategoryId ?? null,
          packageWeightOz: item.packageWeightOz ?? null,
          packageLengthIn: item.packageLengthIn ?? null,
          packageWidthIn: item.packageWidthIn ?? null,
          packageHeightIn: item.packageHeightIn ?? null,
          packageConfirmedByOrganizer: item.packageConfirmedByOrganizer ?? null,
          userEditedFields: userEdited,
          onEbay: !!(item.ebayOfferId || item.ebayListingId),
        });
        rapidCatalogApply = plan.apply;
        rapidCatalogSuggestion = plan.suggestion;
      } catch (enrichErr) {
        console.warn(`[rapidfire] enrichment cascade failed for item ${itemId}:`, enrichErr);
      }

      // P0 fix: ebayShippingClassification was never written by any backend write path
      // (classifyEbayShipping was only ever computed ephemeral for API display in
      // ebayController.ts) — 100% of items platform-wide were stuck on the schema default
      // 'UNKNOWN'. Rapidfire is the primary high-volume AI-tagging write path, so classify
      // here using the exact same final category/tags values being persisted below.
      const finalCategory = !userEdited.includes('category') ? (aiResult.category || item.category) : item.category;
      const finalTags = aiResult.tags || [];

      const updateData = {
        title: !userEdited.includes('title') ? (aiResult.title || item.title) : item.title,
        description: composedDescription,
        category: finalCategory,
        condition: !userEdited.includes('condition') ? (aiResult.condition || item.condition) : item.condition,
        brand: !userEdited.includes('brand') ? (aiResult.brand || item.brand) : item.brand,
        // Color: mirrors brand's exact same organizer-intent-respecting write pattern.
        color: !userEdited.includes('color') ? (aiResult.color || item.color) : item.color,
        // ADR-132: structured record identity from the SAME tagging call (no extra API call).
        // mergeAiRecordIdentity keeps organizer-entered fields and applies the low-confidence rules.
        ...(() => {
          const merged = mergeAiRecordIdentity(item.recordIdentity, aiResult.recordIdentity, { confidence: aiResult.confidence ?? null });
          return merged ? { recordIdentity: merged as unknown as Prisma.InputJsonValue } : {};
        })(),
        // Catalog Enrichment: persist AI-read model/part number when organizer hasn't set one.
        // aiResult.mpn is evidence-only (Vision reads it from visible labels — never inferred).
        // Barcode enrichment below still wins if it provides a more authoritative mpn.
        mpn: !userEdited.includes('mpn') ? (aiResult.mpn || item.mpn) : item.mpn,
        // A recognized trading card is asked about on the NM/LP/MP/HP/DMG scale (ItemCard), so the generic S/A/B/C/D
        // grade is left exactly as it was for it. Non-card items are unchanged.
        conditionGrade: aiResult.card ? item.conditionGrade : (aiResult.suggestedConditionGrade || item.conditionGrade),
        price: !userEdited.includes('price') ? (refinedPrice ?? item.price) : item.price,
        tags: finalTags,
        ebayShippingClassification: classifyEbayShipping(finalCategory, finalTags),
        isAiTagged: true,
        aiConfidence: aiResult.confidence ?? 0.5,
        draftStatus: 'PENDING_REVIEW' as const,
        ...(ebayCategoryId ? { ebayCategoryId, ebayCategoryName } : {}),
        // Barcode enrichment: override AI suggestions for exact-product-match fields.
        // Organizer-set values always win (userEdited gate). AI-set values lose to barcode.
        ...(barcodeEnrichment ? {
          ...(!userEdited.includes('brand') && !item.brand && barcodeEnrichment.brand
            ? { brand: barcodeEnrichment.brand } : {}),
          ...(!item.upc && barcodeEnrichment.upc
            ? { upc: barcodeEnrichment.upc } : {}),
          ...(!userEdited.includes('mpn') && !item.mpn && barcodeEnrichment.mpn
            ? { mpn: barcodeEnrichment.mpn } : {}),
          ...(!userEdited.includes('packageWeightOz') && !item.packageWeightOz && barcodeEnrichment.weightOz != null
            ? { packageWeightOz: barcodeEnrichment.weightOz } : {}),
          ...(!item.packageLengthIn && barcodeEnrichment.lengthIn != null
            ? { packageLengthIn: barcodeEnrichment.lengthIn } : {}),
          ...(!item.packageWidthIn && barcodeEnrichment.widthIn != null
            ? { packageWidthIn: barcodeEnrichment.widthIn } : {}),
          ...(!item.packageHeightIn && barcodeEnrichment.heightIn != null
            ? { packageHeightIn: barcodeEnrichment.heightIn } : {}),
          // Barcode eBay category overrides AI title-based guess (exact product match)
          ...(!userEdited.includes('ebayCategoryId') && barcodeEnrichment.ebayCategoryId
            ? { ebayCategoryId: barcodeEnrichment.ebayCategoryId, ebayCategoryName: barcodeEnrichment.ebayCategoryName ?? ebayCategoryName }
            : {}),
        } : {}),
        // Catalog enrichment: HIGH-confidence auto-fills + suggestion write.
        ...rapidCatalogApply,
        // FIX (2026-09-03): direct-apply Haiku's own vision-read UPC as a last-resort fallback
        // when the cascade itself didn't resolve one, matching the existing barcode-enrichment
        // upc block's guard style above. Confirmed via `grep -rn "aiResult.upc\|aiResult?.upc"
        // packages/backend/src` returning zero consuming matches before this fix -- the AI's own
        // visible-barcode read was extracted every rapidfire pass and silently discarded.
        ...(!rapidCatalogApply.upc && !userEdited.includes('upc') && !item.upc && aiResult?.upc
          ? { upc: aiResult.upc } : {}),
        // A pending card condition suggestion lives in the same JSON, so a re-run keeps it (see cardAiSuggestion.ts).
        // 2026-11-05: the intake review (verify-pass suggestions, consistency/fact/photo/weight notes) rides along in the same
        // JSON under catalogSuggestions.intakeReview; every other key (enrichment, cardSuggestion) is kept.
        ...(() => {
          const base = rapidCatalogSuggestion !== undefined ? withPreservedCardSuggestion(item.catalogSuggestions, rapidCatalogSuggestion) : undefined;
          const next = withIntakeReview(item.catalogSuggestions, base, aiResult.intakeReview);
          return next !== undefined ? { catalogSuggestions: next as any } : {};
        })(),
        // AI package estimate persistence — feeds estimatePackageProfile step-4 AI path.
        // cloudAIService already gates these at packageConfidence >= 0.5 before returning.
        ...(aiResult?.estimatedWeightOz != null && aiResult?.packageConfidence != null ? {
          aiPackageWeightOz: Math.round(aiResult.estimatedWeightOz),
          aiPackageDimsJson: aiResult.estimatedDimensionsIn ?? Prisma.JsonNull,
          aiPackageConfidence: aiResult.packageConfidence,
        } : {}),
      };

      // Optimistic lock: include updatedAt in where clause to detect concurrent edits
      const result = await prisma.item.updateMany({
        where: { id: itemId, updatedAt: snapshotUpdatedAt },
        data: updateData,
      });

      if (result.count === 0) {
        // Optimistic lock failed — organizer edited item while AI was processing
        // Re-fetch organizer's current values and merge intelligently
        console.log(`[rapidfire] Optimistic lock failed for item ${itemId} — organizer edited while AI was processing`);
        const freshItem = await prisma.item.findUnique({ where: { id: itemId } });
        if (freshItem) {
          // Build merged update: only apply AI suggestions where organizer hasn't set a value
          const mergedData: Record<string, unknown> = {};
          for (const [key, aiValue] of Object.entries(updateData)) {
            // Description uses composeDescription against the FRESH value so voice content
            // added during the race window survives. Other fields: only write if absent.
            if (key === 'description') {
              if (!freshItem.userEditedFields?.includes('description') && aiResult.description) {
                const composed = composeDescription(freshItem.description, aiResult.description, 'AUTO').description;
                if (composed !== freshItem.description) {
                  mergedData.description = composed;
                }
              }
              continue;
            }
            // Only use AI value if organizer's current value is null/empty/default
            const freshValue = freshItem[key as keyof typeof freshItem];
            // Skip if organizer has explicitly edited this field
            if (!freshItem.userEditedFields?.includes(key as string)) {
              // Use AI value only if fresh item's value is falsy (null, empty string, default)
              if (!freshValue) {
                mergedData[key] = aiValue;
              }
            }
          }
          // 2026-11-05: keep the intake review notes even when the organizer edited during tagging (the generic loop above
          // skips catalogSuggestions once it holds anything). Organizer field values are untouched; this is notes only.
          if (aiResult.intakeReview) {
            const base = mergedData.catalogSuggestions !== undefined ? mergedData.catalogSuggestions : freshItem.catalogSuggestions;
            mergedData.catalogSuggestions = withIntakeReview(freshItem.catalogSuggestions, base, aiResult.intakeReview);
          }
          // P0 fix: the generic loop above would never let AI-computed ebayShippingClassification
          // through (freshItem.ebayShippingClassification is always a non-empty string default
          // 'UNKNOWN', which never satisfies `!freshValue`) -- explicitly recompute it here using
          // whatever category/tags actually ended up in the merge.
          if (mergedData.category !== undefined || mergedData.tags !== undefined) {
            const mergedCategory = (mergedData.category !== undefined ? mergedData.category : freshItem.category) as string | null;
            const mergedTags = (mergedData.tags !== undefined ? mergedData.tags : freshItem.tags) as string[];
            mergedData.ebayShippingClassification = classifyEbayShipping(mergedCategory, mergedTags);
          }
          // Always set draftStatus to PENDING_REVIEW regardless, except when the organizer published the item while the AI was
          // running: demoting it here would be an unpublish with no marketplace withdrawal (2026-10-11 unpublish rule).
          if (freshItem.draftStatus !== 'PUBLISHED') mergedData.draftStatus = 'PENDING_REVIEW';

          if (Object.keys(mergedData).length > 0) {
            await prisma.item.update({
              where: { id: itemId },
              data: mergedData,
            });
            console.log(`[rapidfire] Item ${itemId} merged after race condition. Applied ${Object.keys(mergedData).length} AI suggestions (organizer values preserved).`);
          }
        }
      } else {
        console.log(`[rapidfire] Item ${itemId} processed successfully. Status: PENDING_REVIEW`);
      }

      // Shadow mode (2026-10-11): store the pricing-engine market estimate beside the model price so the organizer can
      // compare both. Never touches Item.price / aiSuggestedPrice; best-effort (persistShadowPricing never throws).
      await persistShadowPricing(itemId, refinedPrice, aiResult);

      // Card-aware tagging: when the SAME Haiku call recognized a single trading card, create/fill its ItemCard
      // (identity fields only; organizer-set and locked fields always win) and store the suggested NM/LP/MP/HP/DMG
      // condition (or slab grader/grade) as a suggestion on Item.catalogSuggestions.cardSuggestion. conditionCode,
      // grader and grade stay null until the organizer confirms, so the eBay push keeps refusing the card
      // (CARD_CONDITION_UNRESOLVED). Never throws into the job: a card problem must not fail tagging.
      if (aiResult.card) {
        const cardOutcome = await applyAiCardResult(
          prisma as unknown as AiCardDb,
          { itemId, organizerId: item.organizerId ?? organizer?.id ?? null },
          aiResult.card
        );
        console.log(`[rapidfire] Card record for item ${itemId}: ${cardOutcome.status}${'reason' in cardOutcome && cardOutcome.reason ? ` (${cardOutcome.reason})` : ''}`);
      }

      // ADR-package-profile-autoconfirm-2026-08-31: best-effort, non-blocking attempt to
      // pick up a curated PackageProfile match (source CATEGORY/KEYWORD, confidence >= 0.55)
      // the moment this item's category is first known via the rapidfire AI-tagging path --
      // whichever branch above ran (optimistic-lock success or the race-condition merge), the
      // item's category may have just changed, so re-read fresh rather than tracking which
      // local variable ended up winning. Never throws into the job's error handling --
      // computeEffectivePackageWeight() itself is a no-op for items that already have a usable
      // weight or resolve to source AI/SEED (those still require the organizer's manual
      // "Get AI estimate" + Save, unchanged by this ADR).
      try {
        const freshForEstimate = await prisma.item.findUnique({
          where: { id: itemId },
          select: {
            id: true, title: true, description: true, category: true, ebayCategoryId: true,
            ebayShippingOverride: true, packageConfirmedByOrganizer: true, packageWeightOz: true,
            packageLengthIn: true, packageWidthIn: true, packageHeightIn: true, packageType: true,
            aiPackageWeightOz: true, aiPackageDimsJson: true, aiPackageConfidence: true,
          },
        });
        if (freshForEstimate) {
          await computeEffectivePackageWeight({
            ...freshForEstimate,
            packageLengthIn: freshForEstimate.packageLengthIn != null ? Number(freshForEstimate.packageLengthIn) : null,
            packageWidthIn: freshForEstimate.packageWidthIn != null ? Number(freshForEstimate.packageWidthIn) : null,
            packageHeightIn: freshForEstimate.packageHeightIn != null ? Number(freshForEstimate.packageHeightIn) : null,
            aiPackageConfidence: freshForEstimate.aiPackageConfidence != null ? Number(freshForEstimate.aiPackageConfidence) : null,
          });
        }
      } catch (packageEstErr) {
        console.warn(`[rapidfire] curated package-estimate auto-confirm failed for item ${itemId}:`, packageEstErr);
      }

      // 2026-11-05 weight sanity (note only): a package weight filled automatically (category profile / estimate, not the
      // organizer) that is outside the plausible range for this kind of item gets a review note. Never changes the weight.
      if (aiResult.intakeReview) {
        try {
          const fresh = await prisma.item.findUnique({
            where: { id: itemId },
            select: { title: true, packageWeightOz: true, packageConfirmedByOrganizer: true, userEditedFields: true, catalogSuggestions: true },
          });
          const organizerSet = !fresh || fresh.packageConfirmedByOrganizer === true || (fresh.userEditedFields ?? []).includes('packageWeightOz');
          const note = !organizerSet ? storedWeightNote(aiResult.intakeReview.family, fresh?.packageWeightOz ?? null, fresh?.title ?? aiResult.title) : null;
          const stored = fresh ? readIntakeReview(fresh.catalogSuggestions) : null;
          if (note && stored && fresh) {
            const updated = appendIntakeNotes(stored, [note]);
            if (updated !== stored) {
              await prisma.item.update({ where: { id: itemId }, data: { catalogSuggestions: withIntakeReview(fresh.catalogSuggestions, undefined, updated) as any } });
            }
          }
        } catch (weightNoteErr) {
          console.warn(`[rapidfire] stored weight check failed for item ${itemId}:`, weightNoteErr);
        }
      }

      // PRODUCTION grounded identity (ADR grounded-identification-production-2026-07-02).
      // FIRE-AND-FORGET: never blocks this job's completion / the upload response. Fully gated +
      // error-swallowed inside the service; master switch OFF => no-op. Patches the item row when
      // a gated winner lands (the review card picks it up on its next refetch).
      runGroundedIdentityAsync({
        itemId,
        buffers: photoBuffers,
        mimeTypes,
        baseResult: {
          confidence: typeof aiResult.confidence === 'number' ? aiResult.confidence : undefined,
          brand: item.brand ?? aiResult.brand ?? undefined,
          title: aiResult.title ?? item.title ?? undefined,
          category: aiResult.category ?? item.category ?? undefined,
        },
      });
    } catch (aiError) {
      // AI processing failed — log error to aiErrorLog, keep DRAFT status
      const errorMessage = aiError instanceof Error ? aiError.message : String(aiError);
      const newError = { error: errorMessage, timestamp: Date.now() };

      const currentErrors = Array.isArray(item.aiErrorLog) ? item.aiErrorLog : [];
      const updatedErrors = [...currentErrors, newError];

      await prisma.item.update({
        where: { id: itemId },
        data: {
          // draftStatus is left alone: the organizer may have published the item while the AI was running.
          aiErrorLog: updatedErrors
        }
      });

      console.error(`[rapidfire] AI processing failed for item ${itemId}: ${errorMessage}`);
    }
  } catch (error) {
    // Catch-all: any unexpected error should be logged, not thrown
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`[rapidfire] Unexpected error processing item ${itemId}: ${errorMessage}`);

    // Attempt to log error to DB, but don't fail if this also errors
    try {
      const item = await prisma.item.findUnique({ where: { id: itemId } });
      if (item) {
        const newError = { error: errorMessage, timestamp: Date.now() };
        const currentErrors = Array.isArray(item.aiErrorLog) ? item.aiErrorLog : [];
        const updatedErrors = [...currentErrors, newError];

        await prisma.item.update({
          where: { id: itemId },
          data: { aiErrorLog: updatedErrors }
        });
      }
    } catch (dbError) {
      console.error(`[rapidfire] Failed to log error to DB for item ${itemId}:`, dbError);
    }
  }
}

/**
 * Enqueue processRapidDraft for asynchronous execution.
 * Called by /api/upload/rapidfire endpoint to queue job without blocking.
 * Uses setImmediate to ensure caller response is sent first.
 */
export function enqueueProcessRapidDraft(itemId: string): void {
  // 2026-09-29: bounded in-process queue. Each job can fan out to Vision + Haiku + eBay lookups, so a
  // burst of captures must not launch dozens of concurrent paid pipelines. Concurrency is capped and an
  // item that is already queued or running is not enqueued twice (debounce re-fires, retries).
  if (rapidDraftQueuedIds.has(itemId)) return;
  rapidDraftQueuedIds.add(itemId);
  rapidDraftQueue.push(itemId);
  setImmediate(pumpRapidDraftQueue);
}

/** Max processRapidDraft jobs running at once in this process. */
export const RAPID_DRAFT_CONCURRENCY = 3;
const rapidDraftQueue: string[] = [];
const rapidDraftQueuedIds = new Set<string>(); // queued OR running
let rapidDraftActive = 0;

function pumpRapidDraftQueue(): void {
  while (rapidDraftActive < RAPID_DRAFT_CONCURRENCY && rapidDraftQueue.length > 0) {
    const itemId = rapidDraftQueue.shift() as string;
    rapidDraftActive += 1;
    processRapidDraft(itemId)
      .catch((err: unknown) => {
        console.error(`[rapidfire] Uncaught error in processRapidDraft(${itemId}):`, err);
      })
      .finally(() => {
        rapidDraftActive -= 1;
        rapidDraftQueuedIds.delete(itemId);
        pumpRapidDraftQueue();
      });
  }
}

/** Diagnostics / tests: current queue depth and running job count. */
export function getRapidDraftQueueStats(): { queued: number; active: number } {
  return { queued: rapidDraftQueue.length, active: rapidDraftActive };
}
