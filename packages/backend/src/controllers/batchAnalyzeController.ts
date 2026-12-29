/**
 * batchAnalyzeController.ts — ADR-069 Phase 1
 *
 * Batch AI analysis for Cloudinary image URLs with clustering support.
 * Processes 5–20 photos without upload — photos already exist in Cloudinary.
 *
 * NEW FLOW (clustering-first):
 * 1. Receive up to 20 photos
 * 2. Call Haiku clustering to group related items into sets
 * 3. Create one Item per cluster (not per photo)
 * 4. Analyze each cluster in parallel
 * 5. Return cluster summaries (no confidence badges per locked decision 5)
 */

import { Request, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { getAiGate, AiGateContext } from '../middleware/aiUploadGate'; // Smart-tag metering: atomic reservation from the gate, one tag kept per analyzed photo
import {
  analyzeItemImages,
  isCloudAIAvailable,
  clusterPhotos,
  ClusterPhoto
} from '../services/cloudAIService';
import { prisma } from '../lib/prisma';
import axios from 'axios';
import { isSafeFetchUrl, SAFE_FETCH_AXIOS_OPTIONS } from '../utils/safeFetchUrl'; // SSRF guard: imageUrls is caller-supplied
import { trackCloudinaryServe } from '../lib/cloudinaryBandwidthTracker';
import { composeDescription } from '../services/descriptionMerger'; // Item Description Authoring Contract (2026-05-12)
import { getEbayAccessToken, suggestEbayCategoryForTitle, computeEffectivePackageWeight } from './ebayController';
import { decodeBarcodeFromImage } from '../services/serverBarcodeDecoder';
import { lookupByBarcode } from '../services/ebayCatalogLookup';
import { enrichItem, planEnrichmentApply } from '../services/productEnrichment';
import { findCatalogMatches, buildCatalogMatchContext, isCatalogMatchEnabled } from '../services/imageMatchService';
import { getEbayImageMatch, buildEbayMatchContext } from '../services/ebayImageSearchService';
import { runGroundedIdentityAsync } from '../services/groundedIdentityService';
import { classifyEbayShipping } from '../utils/ebayShippingClassifier';
import { applyAiCardResult, withPreservedCardSuggestion, AiCardDb } from '../services/cardAiSuggestion'; // card-aware tagging (same Haiku call, no extra API call)
import { withIntakeReview } from '../services/intakeReview'; // 2026-11-05 intake review notes (catalogSuggestions.intakeReview)
import { effectiveTierForSale, SALE_ENTITLEMENT_SELECT } from '../lib/saleProFeatures';
import { getTierLimit } from '../constants/tierLimits';

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://host.docker.internal:11434';
const OLLAMA_VISION_MODEL = process.env.OLLAMA_VISION_MODEL || 'qwen3-vl:4b';

interface ClusterSummary {
  itemId: string;
  photoIndices: number[];
  isSet: boolean;
  quantity: number;
  suggestedTitle: string;
  suggestedDescription?: string;
  suggestedCategory?: string;
  suggestedCondition?: string;
  suggestedPrice?: number;
  suggestedTags?: string[];
  aiConfidence?: number;
}

/** Photos that are not on any item, and why, in words for the organizer. */
interface LeftOutPhotos {
  photoUrls: string[];
  reason: string;
  /** The plan's photo limit is why. */
  upgradeRequired?: boolean;
}

interface BatchAnalysisResponse {
  clusters: ClusterSummary[];
  totalProcessed: number;
  successCount: number;
  leftOut: LeftOutPhotos[];
}

interface PhotoGroup {
  /** The photos that go on the item. */
  photoIndices: number[];
  /** What the AI said about each of them, in the same order. */
  photos: any[];
  /** More photos of the item than the plan allows. */
  overLimit: number[];
  confidence?: number;
}

/**
 * The items to make out of what the AI answered: every photo once, on one item, and no more on an item than the plan
 * allows. The AI may name a photo twice, one that isn't there, or none at all. A photo it doesn't place is its own item.
 */
export function planPhotoGroups(
  clusters: { photoIndices: number[]; confidence?: number; photos?: any[] }[],
  ungrouped: any[],
  photoCount: number,
  limit: number
): PhotoGroup[] {
  const free = new Set(Array.from({ length: photoCount }, (_, i) => i));
  const roleOf = (photos: unknown, index: number) =>
    Array.isArray(photos) ? photos.find((p) => p?.index === index) : undefined;
  const grouped = clusters.flatMap((cluster): PhotoGroup[] => {
    const named = Array.isArray(cluster?.photoIndices) ? cluster.photoIndices : [];
    const own = named.filter((i) => free.delete(i));
    if (own.length === 0) return [];
    const photoIndices = own.slice(0, limit);
    return [
      {
        photoIndices,
        photos: photoIndices.map((i) => roleOf(cluster.photos, i)),
        overLimit: own.slice(limit),
        confidence: cluster.confidence,
      },
    ];
  });
  const alone = [...free].map((i): PhotoGroup => ({ photoIndices: [i], photos: [roleOf(ungrouped, i)], overLimit: [] }));
  return [...grouped, ...alone];
}

/**
 * POST /api/upload/batch-analyze
 *
 * Body: { imageUrls: string[] } — array of Cloudinary URLs (already uploaded)
 *
 * NEW FLOW (ADR-069 Phase 1):
 * 1. Download all images
 * 2. Call clusterPhotos() to group them
 * 3. For each cluster: create 1 Item record
 * 4. Analyze each cluster in parallel
 * 5. Return cluster summaries, and which photos are on no item and why (leftOut)
 *
 * If clustering fails, fall back to one-item-per-photo (old behavior).
 */
/** Image MIME types we will pass on to the vision providers. */
const ANALYZABLE_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif']);
const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif',
};

/**
 * Real MIME type for a downloaded image: the upstream Content-Type when it is an image type we
 * support, else the URL path extension, else image/jpeg. (Was hardcoded image/jpeg for everything,
 * which mislabels PNG/WebP uploads for the vision providers.)
 */
export function detectImageMime(url: string, contentTypeHeader?: unknown): string {
  const header = typeof contentTypeHeader === 'string' ? contentTypeHeader.split(';')[0].trim().toLowerCase() : '';
  if (header === 'image/jpg') return 'image/jpeg';
  if (ANALYZABLE_IMAGE_MIME.has(header)) return header;
  try {
    const ext = new URL(url).pathname.split('.').pop()?.toLowerCase() ?? '';
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  } catch {
    // unparseable URL: default below
  }
  return 'image/jpeg';
}

export const batchAnalyzeImages = async (req: AuthRequest, res: Response): Promise<void> => {
  // Smart tags actually spent (one per analyzed photo). The gate reserved imageUrls.length up front
  // (atomically); gate.settle(spentTags) keeps what was spent and refunds the rest.
  let spentTags = 0;
  let gateCtx: AiGateContext | undefined;
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      res.status(403).json({ message: 'Access denied. Organizer access required.' });
      return;
    }

    // Fail closed: this handler spends Vision + Haiku (+ eBay image search) money and creates Items, so
    // it must only run behind organizerAiGate (organizer role, saleId ownership, atomic quota
    // reservation). The organizer id used for every write comes from the gate, never from a fallback.
    gateCtx = getAiGate(res);
    if (!gateCtx) {
      res.status(403).json({ message: 'Smart tagging access could not be verified.' });
      return;
    }
    const gate = gateCtx;

    const { imageUrls, saleId } = req.body;

    if (!Array.isArray(imageUrls) || imageUrls.length === 0) {
      res.status(400).json({ message: 'imageUrls must be a non-empty array' });
      return;
    }

    if (imageUrls.length > 20) {
      res.status(400).json({ message: 'Maximum 20 images allowed per batch' });
      return;
    }

    if (!saleId || typeof saleId !== 'string') {
      res.status(400).json({ message: 'saleId is required' });
      return;
    }

    // Fetch sale to get organizerId (needed to denormalize onto created Items)
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      select: SALE_ENTITLEMENT_SELECT,
    });
    if (!sale) {
      res.status(404).json({ message: 'Sale not found' });
      return;
    }
    if (sale.organizerId !== gate.organizerId || (gate.saleId && gate.saleId !== saleId)) {
      res.status(403).json({ message: 'Access denied. Not your sale.' });
      return;
    }

    // Step 1: Download all images from Cloudinary
    const downloadedImages: { buffer: Buffer; mimeType: string; url: string }[] = [];
    const leftOut: LeftOutPhotos[] = [];

    for (const photoUrl of new Set<string>(imageUrls)) {
      // SSRF guard: imageUrls come from the request body, so only https Cloudinary (or
      // SAFE_FETCH_ALLOWED_HOSTS) URLs are fetched, and redirects are never followed.
      if (!isSafeFetchUrl(photoUrl)) {
        console.warn('[batch-analyze] Skipping image URL that is not an allowed https image host');
        continue;
      }
      trackCloudinaryServe();

      try {
        const response = await axios.get(photoUrl, {
          ...SAFE_FETCH_AXIOS_OPTIONS,
          responseType: 'arraybuffer',
          timeout: 15000,
        });
        downloadedImages.push({
          buffer: Buffer.from(response.data),
          mimeType: detectImageMime(photoUrl, response.headers?.['content-type']),
          url: photoUrl,
        });
      } catch (err: any) {
        console.error(`Failed to download image ${photoUrl}:`, err.message);
        // Partial result: skip this image, continue with others
      }
    }

    if (downloadedImages.length === 0) {
      res.status(400).json({ message: 'Failed to download any images' });
      return;
    }
    const unread = [...new Set<string>(imageUrls)].filter((url) => !downloadedImages.some((img) => img.url === url));
    if (unread.length > 0) leftOut.push({ photoUrls: unread, reason: 'We could not read these.' });

    // Step 2: Cluster the photos (ADR-069 Phase 1 + Phase 2)
    let clusterGroups: Array<{ photoIndices: number[]; detectedType: string; confidence: number; photos?: any[] }> = [];
    let ungroupedPhotos: any[] = [];

    try {
      const clusterResult = await clusterPhotos(downloadedImages.map(img => img.buffer.toString('base64')));
      clusterGroups = clusterResult.clusters || [];
      ungroupedPhotos = clusterResult.ungrouped || [];
    } catch (clusterError) {
      console.warn('[batchAnalyzeController] Clustering failed, falling back to one-item-per-photo:', clusterError);
      // Fallback: treat each photo as its own cluster with UNKNOWN role
      clusterGroups = downloadedImages.map((_, i) => ({
        photoIndices: [i],
        detectedType: 'Single Item',
        confidence: 0.5,
        photos: [
          {
            index: i,
            photoRole: 'UNKNOWN',
            roleReasoning: 'Clustering failed; defaulted to UNKNOWN',
          },
        ],
      }));
      ungroupedPhotos = [];
    }

    // Step 3: Create Item records for clusters + ungrouped photos
    // Map<clusterIndex, itemId>: a failed create must NOT shift later clusters onto the wrong item
    // (the old push-only array was indexed by cluster position).
    const itemIdByClusterIdx = new Map<number, string>();
    // What the item pages show. The Photo rows made below are not read there.
    const urlsOf = (indices: number[]) => indices.map((i) => downloadedImages[i]?.url).filter(Boolean);

    // The same limit as for adding a photo to an item (itemController addItemPhoto).
    const tier = effectiveTierForSale(sale, { id: gate.organizerId, subscriptionTier: gate.tier });
    const photoLimit = getTierLimit(tier, 'photosPerItem');
    const groups = planPhotoGroups(clusterGroups, ungroupedPhotos, downloadedImages.length, photoLimit);

    for (let clusterIdx = 0; clusterIdx < groups.length; clusterIdx++) {
      const { photoIndices, overLimit, confidence } = groups[clusterIdx];
      const quantity = photoIndices.length + overLimit.length; // photos the plan has no room for show copies too
      try {
        const item = await prisma.item.create({
          data: {
            title: 'Item', // Placeholder; will be updated by Haiku analysis
            quantity,
            isSet: quantity > 1,
            clusterConfidence: confidence,
            isAiTagged: true,
            saleId,
            organizerId: sale.organizerId,
            embedding: [],
            photoUrls: urlsOf(photoIndices),
          },
        });
        itemIdByClusterIdx.set(clusterIdx, item.id);
      } catch (err) {
        console.error('Failed to create Item for cluster:', err);
        leftOut.push({ photoUrls: urlsOf([...photoIndices, ...overLimit]), reason: 'We could not save an item for these.' });
      }
    }

    // Step 4: Analyze each cluster in parallel
    const useCloudAI = isCloudAIAvailable();
    const results: ClusterSummary[] = [];

    const CONCURRENCY_LIMIT = 5;
    const allClustersMaybe = groups.map((g, idx) => ({ ...g, itemId: itemIdByClusterIdx.get(idx) }));
    // A cluster whose Item could not be created is skipped (no paid analysis for a row we cannot save).
    const allClusters: Array<(typeof allClustersMaybe)[number] & { itemId: string }> = [];
    for (const c of allClustersMaybe) {
      if (!c.itemId) {
        console.error('[batch-analyze] Skipping cluster with no created Item (create failed)');
        continue;
      }
      allClusters.push({ ...c, itemId: c.itemId });
    }

    for (let i = 0; i < allClusters.length; i += CONCURRENCY_LIMIT) {
      const batch = allClusters.slice(i, i + CONCURRENCY_LIMIT);

      const batchResults = await Promise.allSettled(
        batch.map(async (clusterSpec) => {
          const { photoIndices, itemId, photos: photoRoleData, overLimit } = clusterSpec;
          const quantity = photoIndices.length + overLimit.length;

          // Get images for this cluster
          const clusterImages = photoIndices.map(idx => downloadedImages[idx]);

          // Phase 2: Build ClusterPhoto array for role-context analysis
          const clusterPhotosForAnalysis: ClusterPhoto[] = [];

          // Create Photo records with roles (Phase 2)
          try {
            for (let i = 0; i < photoIndices.length; i++) {
              const photoIdx = photoIndices[i];
              const photoUrl = downloadedImages[photoIdx].url;
              const photoMetadata = photoRoleData?.[i] || { index: photoIdx, photoRole: 'UNKNOWN', roleReasoning: 'No role assigned' };

              // Map photoRole string to enum value, defaulting to UNKNOWN if invalid
              let photoRole: string = photoMetadata.photoRole || 'UNKNOWN';
              const validRoles = ['FRONT', 'BACK_STAMP', 'DETAIL_DAMAGE', 'LABEL_BRAND', 'MULTI_ANGLE', 'UNKNOWN'];
              if (!validRoles.includes(photoRole)) {
                photoRole = 'UNKNOWN';
              }

              // Track for role-context analysis (Phase 2)
              clusterPhotosForAnalysis.push({
                index: i,
                photoRole: photoRole as any,
                roleReasoning: photoMetadata.roleReasoning,
              });

              await prisma.photo.create({
                data: {
                  itemId,
                  url: photoUrl,
                  photoRole: photoRole as any, // TypeScript will enforce enum at compile time
                  roleReasoning: photoMetadata.roleReasoning,
                  isPrimary: i === 0, // First photo in cluster is primary
                },
              });
            }
          } catch (err: any) {
            console.error(`Failed to create Photo records for item ${itemId}:`, err.message);
          }

          let analysis: any = null;
          // 2026-11-05: organizer-edited fields for the intake verify pass (it never auto-corrects these).
          let batchUserEdited: string[] = [];
          // Validated card block from the cloud AI result only (the Ollama fallback JSON is unvalidated and never carries one).
          let cloudCard: any = null;

          // Organizer-intent gate: skip AI pipeline when all core fields are already
          // set by the organizer (mirrors processRapidDraft.ts lines 113–130).
          // For freshly-created items this will never fire (userEditedFields=[]),
          // but guards against re-analysis of pre-existing organizer-filled items.
          try {
            const gateItem = await prisma.item.findUnique({
              where: { id: itemId },
              select: { userEditedFields: true, title: true, category: true, condition: true, price: true, brand: true },
            });
            if (gateItem) {
              const gateEditedFields = gateItem.userEditedFields ?? [];
              batchUserEdited = gateEditedFields;
              const coreFields = ['title', 'category', 'condition', 'price', 'brand'] as const;
              const allOrganizerFilled = coreFields.every(field => {
                if (gateEditedFields.includes(field)) return true;
                const val = (gateItem as any)[field];
                return val !== null && val !== undefined && val !== '';
              });
              if (allOrganizerFilled) {
                console.log(`[AI] Skipping — organizer fields complete for item ${itemId}`);
                return {
                  itemId,
                  photoIndices,
                  isSet: quantity > 1,
                  quantity,
                  suggestedTitle: gateItem.title || 'Item',
                  suggestedDescription: undefined,
                  suggestedCategory: gateItem.category ?? undefined,
                  suggestedCondition: gateItem.condition ?? undefined,
                  suggestedPrice: gateItem.price ? gateItem.price : undefined, // Item.price is dollars (Float), no cents conversion
                  suggestedTags: [],
                  aiConfidence: undefined,
                } as ClusterSummary;
              }
            }
          } catch (gateErr) {
            console.warn(`[AI] Organizer-intent gate check failed for item ${itemId}; proceeding with AI:`, gateErr);
          }

          if (useCloudAI) {
            try {
              const imageBuffers = clusterImages.map(img => img.buffer);
              const mimeTypes = clusterImages.map(img => img.mimeType);
              // Phase 2: Pass clusterPhotos for role-context analysis
              analysis = await analyzeItemImages(imageBuffers, mimeTypes, undefined, clusterPhotosForAnalysis, {
                userEditedFields: batchUserEdited,
                organizerWeightSet: batchUserEdited.includes('packageWeightOz'),
                logLabel: `batch item=${itemId}`,
              });
              cloudCard = analysis?.card ?? null;
            } catch (err: any) {
              console.error(`Cloud AI error for item ${itemId}:`, err.message);
            }
          }

          // Fallback to Ollama if Cloud AI unavailable or failed
          if (!analysis) {
            try {
              const ollamaPrompt = `You are a secondary-sale pricing assistant (estate sales, yard sales, auctions, flea markets, consignment). Look at this image and respond with ONLY valid JSON (no markdown, no explanation):
{
  "title": "short specific title (include material, era, or maker if visible)",
  "description": "1-2 sentence description mentioning condition and notable features",
  "category": "one of: Furniture, Electronics, Clothing, Books, Kitchenware, Tools, Art, Jewelry, Toys, Sports, Collectibles, Glassware, Linens, Other",
  "condition": "one of: NEW, USED, REFURBISHED, PARTS_OR_REPAIR",
  "suggestedPrice": 12.50,
  "suggestedTags": ["Tag1", "Tag2", "Tag3"]
}`;

              const base64Images = clusterImages.map(img => img.buffer.toString('base64'));

              // ADR 2026-07-01 §6: catalog-match evidence in the Ollama fallback
              // prompt too, using the primary (first) cluster image. Best-effort —
              // never blocks the fallback path if the embedding service is down.
              let catalogMatchContext = '';
              if (isCatalogMatchEnabled() && clusterImages.length > 0) {
                try {
                  const matches = await findCatalogMatches(clusterImages[0].buffer, clusterImages[0].mimeType);
                  catalogMatchContext = buildCatalogMatchContext(matches);
                } catch {
                  // catalog match best-effort — proceed without it
                }
              }

              let ebayMatchContext = '';
              try {
                if (base64Images.length > 0) ebayMatchContext = buildEbayMatchContext(await getEbayImageMatch(base64Images[0]));
              } catch { /* eBay image-search best-effort (ADR-ebay-searchbyimage-tagging-2026-07-02) */ }
              const aiResponse = await axios.post(
                `${OLLAMA_URL}/api/generate`,
                {
                  model: OLLAMA_VISION_MODEL,
                  prompt: ollamaPrompt + catalogMatchContext + ebayMatchContext,
                  images: base64Images.slice(0, 1), // Ollama: use primary image only
                  stream: false,
                },
                { timeout: 45000 }
              );
              const raw = aiResponse.data.response
                .replace(/```json\n?|\n?```/g, '')
                .trim();
              analysis = JSON.parse(raw);
            } catch (err) {
              console.error(`Ollama error for item ${itemId}:`, err);
            }
          }

          // Smart-tag metering (2026-09-29): count one tag per photo that was actually analyzed, after a
          // successful analysis only (organizer-intent skips above return before reaching here).
          if (analysis) {
            spentTags += clusterImages.length;
          }

          // #319/#325/#328: Backfill Photo.orderIndex from Vision quality scores (fire-and-forget)
          // analyzeItemImages() returns photoOrderIndices sorted by Vision label confidence.
          // Map each sorted position back to the original URL and write orderIndex + isPrimary.
          if (analysis?.photoOrderIndices && analysis.photoOrderIndices.length > 0) {
            const orderIndices: number[] = analysis.photoOrderIndices;
            Promise.all(
              orderIndices.map((origPhotoIdx, sortedPosition) => {
                const photoUrl = downloadedImages[photoIndices[origPhotoIdx]]?.url;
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

          // Build cluster summary
          const summary: ClusterSummary = {
            itemId,
            photoIndices,
            isSet: quantity > 1,
            quantity,
            suggestedTitle: analysis?.title || 'Item',
            suggestedDescription: analysis?.description || 'No description available',
            suggestedCategory: analysis?.category || 'Other',
            suggestedCondition: analysis?.condition || 'USED',
            suggestedPrice: analysis?.suggestedPrice || 10,
            suggestedTags: analysis?.tags || analysis?.suggestedTags || [],
            aiConfidence: analysis?.confidence || 0.5,
          };

          // Update Item record with AI analysis
          // Description routed through composeDescription so voice content (if any) is preserved (2026-05-12)
          try {
            const existing = await prisma.item.findUnique({
              where: { id: itemId },
              select: {
                description: true, userEditedFields: true, ebayCategoryId: true,
                ebayCategoryName: true,
                brand: true, mpn: true, fccId: true, upc: true, ean: true, isbn: true,
                packageWeightOz: true, packageLengthIn: true, packageWidthIn: true,
                packageHeightIn: true, packageConfirmedByOrganizer: true,
                ebayEpid: true, ebayOfferId: true, ebayListingId: true,
                catalogSuggestions: true, // read so a pending cardSuggestion survives the catalogSuggestions write below
              },
            });
            const userEdited = existing?.userEditedFields ?? [];
            // No userEditedFields gate on description — composeDescription with 'AUTO' merges safely:
            // voice content (above sentinel) is never touched; AI appends below sentinel only.
            const nextDescription = summary.suggestedDescription
              ? composeDescription(existing?.description ?? null, summary.suggestedDescription, 'AUTO').description
              : existing?.description ?? summary.suggestedDescription;

            // eBay category auto-fill: non-blocking enrichment
            let ebayCategoryId: string | undefined;
            let ebayCategoryName: string | undefined;
            if (!userEdited.includes('ebayCategoryId') && !existing?.ebayCategoryId && summary.suggestedTitle) {
              try {
                // Unified domain-aware resolver (ADR 2026-06-14) — same logic as the
                // push path. Pass summary.suggestedCategory as the domain hint so the
                // camera path also picks within the right eBay top-level.
                const resolved = await suggestEbayCategoryForTitle(
                  summary.suggestedTitle,
                  summary.suggestedCategory
                );
                if (resolved) {
                  ebayCategoryId = resolved.categoryId;
                  ebayCategoryName = resolved.categoryName;
                }
              } catch (ebayErr) {
                console.warn(`[batchAnalyze] eBay category suggestion failed for item ${itemId}:`, ebayErr);
              }
            }

            // Barcode auto-detection: scan EVERY photo in the cluster (a dedicated barcode shot is
            // rarely the first). Non-blocking — any error = silent skip. A UPC/EAN/ISBN hit with a
            // catalog match wins; otherwise the first decoded code is still stored on the item.
            let batchBarcodeEnrichment: import('../services/ebayCatalogLookup').EbayCatalogResult | null = null;
            let batchDecodedBarcode: { code: string; type?: string } | undefined = undefined;
            for (const img of clusterImages.slice(0, 12)) {
              try {
                if (!img?.buffer) continue;
                const detected = await decodeBarcodeFromImage(img.buffer);
                if (!detected) continue;
                console.log(`[batchAnalyze] Barcode detected for item ${itemId}: ${detected.code} (${detected.codeType})`);
                if (!batchDecodedBarcode) batchDecodedBarcode = { code: detected.code, type: detected.codeType };
                batchBarcodeEnrichment = await lookupByBarcode(detected.code, detected.codeType);
                if (batchBarcodeEnrichment) {
                  console.log(`[batchAnalyze] Barcode enrichment found for item ${itemId}: "${batchBarcodeEnrichment.title}"`);
                  batchDecodedBarcode = { code: detected.code, type: detected.codeType };
                  break; // First catalog hit wins
                }
              } catch {
                // Non-blocking — never interrupt batch analysis
              }
            }

            // Enrichment cascade (ADR 2026-06-14): unified provider cascade. Stores any
            // decoded barcode straight onto upc/ean, then runs localBarcode → openLibrary →
            // openFoodFacts → ebayCatalog → goUpc(off) → aiEstimate. HIGH/authoritative
            // results auto-fill EMPTY fields (organizer values always win); weaker results
            // become a `catalogSuggestions` write.
            let catalogApply: Record<string, any> = {};
            let catalogSuggestionWrite: any = undefined;
            try {
              const enrichInput = {
                title: summary.suggestedTitle,
                brand: existing?.brand ?? analysis?.brand ?? null,
                mpn: existing?.mpn ?? analysis?.mpn ?? null,
                // FIX (2026-09-03): was missing the analysis?.upc fallback that brand/mpn already
                // have -- Haiku's own freshly-read UPC (evidence-only, never invented per its own
                // prompt) never reached the enrichment cascade on this ingestion path either.
                upc: existing?.upc ?? analysis?.upc ?? null,
                ean: existing?.ean ?? null,
                isbn: existing?.isbn ?? null,
                tags: summary.suggestedTags ?? null,
              };
              const { merged } = await enrichItem(enrichInput, {
                decodedBarcode: batchDecodedBarcode,
                aiResult: analysis,
                organizerId: sale.organizerId,
                categoryHint: { id: existing?.ebayCategoryId ?? ebayCategoryId ?? null, name: existing?.ebayCategoryName ?? ebayCategoryName ?? null },
              });
              const plan = planEnrichmentApply(merged, {
                brand: existing?.brand ?? null,
                mpn: existing?.mpn ?? null,
                upc: existing?.upc ?? null,
                ean: existing?.ean ?? null,
                isbn: existing?.isbn ?? null,
                fccId: existing?.fccId ?? null, // FCC ID: organizer-set value wins (also gated by userEditedFields)
                ebayEpid: existing?.ebayEpid ?? null,
                ebayCategoryId: existing?.ebayCategoryId ?? null,
                packageWeightOz: existing?.packageWeightOz ?? null,
                packageLengthIn: existing?.packageLengthIn ?? null,
                packageWidthIn: existing?.packageWidthIn ?? null,
                packageHeightIn: existing?.packageHeightIn ?? null,
                packageConfirmedByOrganizer: existing?.packageConfirmedByOrganizer ?? null,
                userEditedFields: existing?.userEditedFields ?? [],
                onEbay: !!(existing?.ebayOfferId || existing?.ebayListingId),
              });
              catalogApply = plan.apply;
              catalogSuggestionWrite = plan.suggestion;
            } catch (enrichErr) {
              console.warn(`[batchAnalyze] enrichment cascade failed for item ${itemId}:`, enrichErr);
            }

            await prisma.item.update({
              where: { id: itemId },
              data: {
                title: summary.suggestedTitle,
                description: nextDescription,
                category: summary.suggestedCategory,
                condition: summary.suggestedCondition,
                // Item.price is dollars (Float?), and suggestedPrice is dollars (cloudAIService converts the orchestrator's cents).
                // This used to write suggestedPrice * 100, so a $12 suggestion landed as $1,200.
                price: summary.suggestedPrice ? summary.suggestedPrice : undefined,
                tags: summary.suggestedTags,
                // P0 fix: ebayShippingClassification was never written by any backend
                // write path — classifyEbayShipping was only ever computed ephemeral for
                // API display in ebayController.ts. 100% of items were stuck on the schema
                // default 'UNKNOWN'. Keep it in sync with whatever category/tags land here.
                ebayShippingClassification: classifyEbayShipping(summary.suggestedCategory ?? null, summary.suggestedTags ?? []),
                aiConfidence: summary.aiConfidence,
                ...(ebayCategoryId ? { ebayCategoryId, ebayCategoryName } : {}),
                // Barcode enrichment: exact-product-match fields. Organizer values win.
                ...(batchBarcodeEnrichment ? {
                  ...(existing && !userEdited.includes('brand') && !(existing as any).brand && batchBarcodeEnrichment.brand
                    ? { brand: batchBarcodeEnrichment.brand } : {}),
                  ...((existing && !(existing as any).upc) && batchBarcodeEnrichment.upc
                    ? { upc: batchBarcodeEnrichment.upc } : {}),
                  ...(existing && !userEdited.includes('mpn') && !(existing as any).mpn && batchBarcodeEnrichment.mpn
                    ? { mpn: batchBarcodeEnrichment.mpn } : {}),
                  ...(existing && !userEdited.includes('packageWeightOz') && !(existing as any).packageWeightOz && batchBarcodeEnrichment.weightOz != null
                    ? { packageWeightOz: batchBarcodeEnrichment.weightOz } : {}),
                  ...(existing && !(existing as any).packageLengthIn && batchBarcodeEnrichment.lengthIn != null
                    ? { packageLengthIn: batchBarcodeEnrichment.lengthIn } : {}),
                  ...(existing && !(existing as any).packageWidthIn && batchBarcodeEnrichment.widthIn != null
                    ? { packageWidthIn: batchBarcodeEnrichment.widthIn } : {}),
                  ...(existing && !(existing as any).packageHeightIn && batchBarcodeEnrichment.heightIn != null
                    ? { packageHeightIn: batchBarcodeEnrichment.heightIn } : {}),
                  // Barcode eBay category overrides AI title-based guess
                  ...(!userEdited.includes('ebayCategoryId') && batchBarcodeEnrichment.ebayCategoryId
                    ? { ebayCategoryId: batchBarcodeEnrichment.ebayCategoryId, ebayCategoryName: batchBarcodeEnrichment.ebayCategoryName ?? ebayCategoryName }
                    : {}),
                } : {}),
                // Catalog enrichment: HIGH-confidence auto-fills + suggestion write.
                ...catalogApply,
                // FIX (2026-09-03): direct-apply Haiku's own vision-read UPC as a last-resort
                // fallback when the cascade itself didn't resolve one, matching the existing
                // barcode-enrichment upc block's guard style above. Confirmed via
                // `grep -rn "result.upc\|analysis?.upc" packages/backend/src` returning zero
                // consuming matches before this fix -- the AI's own visible-barcode read was
                // extracted every batch-tag pass and silently discarded every time.
                ...(!catalogApply.upc && !userEdited.includes('upc') && !(existing as any)?.upc && analysis?.upc
                  ? { upc: analysis.upc } : {}),
                // The write REPLACES the whole JSON, so a stored cardSuggestion (pending seller-confirm card condition or slab read) is carried over.
                ...(catalogSuggestionWrite !== undefined ? { catalogSuggestions: withPreservedCardSuggestion(existing?.catalogSuggestions, catalogSuggestionWrite) } : {}),
                // 2026-11-05: intake review notes (verify-pass suggestions, checks) in the same JSON, other keys kept.
                ...(analysis?.intakeReview ? {
                  catalogSuggestions: withIntakeReview(
                    existing?.catalogSuggestions,
                    catalogSuggestionWrite !== undefined ? withPreservedCardSuggestion(existing?.catalogSuggestions, catalogSuggestionWrite) : undefined,
                    analysis.intakeReview,
                  ) as any,
                } : {}),
                // AI package estimate persistence — feeds estimatePackageProfile step-4 AI path.
                // cloudAIService already gates these at packageConfidence >= 0.5 before returning.
                ...(analysis?.estimatedWeightOz != null && analysis?.packageConfidence != null ? {
                  aiPackageWeightOz: Math.round(analysis.estimatedWeightOz),
                  aiPackageDimsJson: analysis.estimatedDimensionsIn ?? null,
                  aiPackageConfidence: analysis.packageConfidence,
                } : {}),
              },
            });

            // Card-aware tagging (same Haiku result, no extra API call): create/fill the ItemCard identity and store the suggested
            // condition (or slab read) on Item.catalogSuggestions.cardSuggestion. Runs AFTER the item update so the suggestion store
            // re-reads the final catalogSuggestions. Never writes the card condition, never overwrites organizer-set or locked
            // fields, never re-suggests over a confirmed condition, and never fails the batch item. No generic conditionGrade is
            // written on this path at all (cloudAIService also clears its generic grade suggestion for cards).
            if (cloudCard) {
              try {
                const cardOutcome = await applyAiCardResult(
                  prisma as unknown as AiCardDb,
                  { itemId, organizerId: sale.organizerId },
                  cloudCard,
                );
                console.log(`[batchAnalyze] Card record for item ${itemId}: ${cardOutcome.status}${'reason' in cardOutcome && cardOutcome.reason ? ` (${cardOutcome.reason})` : ''}`);
              } catch (cardErr: any) {
                console.warn(`[batchAnalyze] card record write failed (non-fatal) for item ${itemId}:`, cardErr?.message || cardErr);
              }
            }
          } catch (err) {
            console.error(`Failed to update Item ${itemId}:`, err);
          }

          // ADR-package-profile-autoconfirm-2026-08-31: best-effort, non-blocking attempt to
          // pick up a curated PackageProfile match (source CATEGORY/KEYWORD, confidence >=
          // 0.55) the moment this item's category is first known, so a NEW record/CD/comic/etc.
          // shows weight/dims immediately rather than only after an organizer later hits the
          // FB-export path or the "Get AI estimate" endpoint. Re-reads the item fresh since the
          // update above may have changed category/other fields used by the cascade. Never
          // throws into the batch response -- computeEffectivePackageWeight() itself is a no-op
          // for items that already have a usable weight or resolve to source AI/SEED (those
          // still require the organizer's manual confirm, unchanged by this ADR).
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
            console.warn(`[batchAnalyze] curated package-estimate auto-confirm failed for item ${itemId}:`, packageEstErr);
          }

          // PRODUCTION grounded identity (ADR grounded-identification-production-2026-07-02).
          // FIRE-AND-FORGET on the SAME already-downloaded cluster buffers — never blocks this
          // batch response. Fully gated + error-swallowed inside the service; master switch OFF =>
          // no-op. Patches the item row when a gated winner lands (review card refetch picks it up).
          try {
            runGroundedIdentityAsync({
              itemId,
              buffers: clusterImages.map(img => img.buffer),
              mimeTypes: clusterImages.map(img => img.mimeType),
              baseResult: {
                confidence: typeof analysis?.confidence === 'number' ? analysis.confidence : undefined,
                brand: analysis?.brand ?? undefined,
                title: (analysis?.title ?? summary.suggestedTitle) ?? undefined,
                category: (analysis?.category ?? summary.suggestedCategory) ?? undefined,
              },
            });
          } catch { /* fire-and-forget — never affects the batch response */ }

          return summary;
        })
      );

      batchResults.forEach((r) => {
        if (r.status === 'fulfilled') {
          results.push(r.value as ClusterSummary);
        } else {
          console.error('Cluster analysis failed:', r.reason);
        }
      });
    }

    for (const { itemId, photoIndices, overLimit } of allClusters) {
      if (overLimit.length === 0) continue;
      const title = results.find((r) => r.itemId === itemId)?.suggestedTitle;
      leftOut.push({
        photoUrls: urlsOf(overLimit),
        reason: `${title && title !== 'Item' ? `"${title}"` : 'Their item'} has the ${photoIndices.length} photos your plan allows per item.`,
        upgradeRequired: true,
      });
    }

    const response: BatchAnalysisResponse = {
      // The caller knows the photos by their place in its own list.
      clusters: results.map((r) => ({ ...r, photoIndices: r.photoIndices.map((i) => imageUrls.indexOf(downloadedImages[i].url)) })),
      totalProcessed: results.length,
      successCount: results.filter(r => r.suggestedTitle !== 'Error').length,
      leftOut,
    };

    await gate.settle(spentTags);
    res.json(response); return;
  } catch (error) {
    console.error('batchAnalyzeImages error:', error);
    if (gateCtx) await gateCtx.settle(spentTags);
    if (!res.headersSent) {
      res.status(500).json({ message: 'Batch analysis failed' });
    }
  }
};
