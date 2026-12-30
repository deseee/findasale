import { Request, Response } from 'express';
import { v2 as cloudinary } from 'cloudinary';
import multer from 'multer';
import { UPLOAD_FIELD_LIMITS, UploadTypeError } from '../middleware/uploadErrors';
import axios from 'axios';
import { analyzeItemImage, isCloudAIAvailable } from '../services/cloudAIService';
import { findCatalogMatches, buildCatalogMatchContext, isCatalogMatchEnabled } from '../services/imageMatchService';
import { getEbayImageMatch, buildEbayMatchContext } from '../services/ebayImageSearchService';
import { enqueueProcessRapidDraft } from '../jobs/processRapidDraft';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import { trackCloudinaryServe } from '../lib/cloudinaryBandwidthTracker';
import { getAiGate, resolveTier, MAX_RAPID_BATCH_FILES } from '../middleware/aiUploadGate'; // paid-AI route gate (organizer + ownership + atomic quota reservation)
import { checkAiTagQuota } from '../lib/aiTagsQuotaTracker';
import { prepareImageForPublicUpload } from '../utils/imageMetadata';
import { ensureCurrentTermsId } from '../services/consignorTermsService';
import { capturedItemId, capturedPhotoName, findCapturedItem, isCapturedPhoto, isCaptureId, isTakenBack, markTakenBack, wasDeleted, CapturedItem } from '../services/captureIdempotency';
import { createOrFindExisting } from '../utils/uniqueViolation';
import { platformPublicIdFromUrl } from '../utils/cloudinaryOwnership';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// P1 SECURITY FIX: MIME type whitelist for image uploads (prevents SVG/HTML injection)
const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif'];

// P1 SECURITY FIX: Magic bytes validation function (server-side file signature check)
function validateImageMagicBytes(buffer: Buffer): boolean {
  if (buffer.length < 4) return false;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return true;
  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return true;
  // GIF: 47 49 46 38
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return true;
  // WebP: 52 49 46 46 ... 57 45 42 50
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer.length > 11 && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return true;
  // HEIC/HEIF: check for 'ftyp' at offset 4
  if (buffer.length > 11 && buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) return true;

  return false;
}

// Multer — memory storage (buffers go straight to Cloudinary, no disk writes)
// P1 SECURITY FIX: Added fileFilter to enforce MIME type whitelist
export const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB max
    ...UPLOAD_FIELD_LIMITS,
  },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new UploadTypeError(`Invalid file type: ${file.mimetype}. Only JPEG, PNG, WebP, GIF, HEIC allowed.`));
    }
  },
});

// Debounce AI analysis to allow "+" button usage (multi-photo grouping)
export const rapidfireAIDebounce = new Map<string, ReturnType<typeof setTimeout>>();
export const heldAnalysisItems = new Set<string>(); // Track items where user explicitly held analysis via hold-analysis endpoint
export const RAPIDFIRE_AI_DELAY_MS = 4500; // 4.5s window for user to add more photos via "+"

export function resetRapidDraftDebounce(itemId: string): void {
  // Do NOT restart the debounce if the item is in hold state
  if (heldAnalysisItems.has(itemId)) {
    return; // Item is held; don't reset the timer
  }
  const existingTimer = rapidfireAIDebounce.get(itemId);
  if (existingTimer) clearTimeout(existingTimer);
  const timer = setTimeout(() => {
    rapidfireAIDebounce.delete(itemId);
    enqueueProcessRapidDraft(itemId);
  }, RAPIDFIRE_AI_DELAY_MS);
  rapidfireAIDebounce.set(itemId, timer);
}

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://host.docker.internal:11434';
const OLLAMA_VISION_MODEL = process.env.OLLAMA_VISION_MODEL || 'qwen3-vl:4b';

// ── Cloudinary image variants ─────────────────────────────────────────
// Transformation URLs are generated on-the-fly from the original URL.
// This ensures the public_id is always preserved and URLs remain valid.
export interface CloudinaryUrls {
  original: string;
  thumbnail: string;
  optimized: string;
  full: string;
}

// Upload a single buffer to Cloudinary — returns multi-res URLs
// Retry wrapper for Cloudinary 420 rate limit errors (rapid-fire mode fires in bursts)
// Exported 2026-08-28 (Curio ADR) so curioController.ts can reuse this instead of duplicating
// Cloudinary upload logic -- behavior is completely unchanged for every existing caller in this file.
// `name`: what to call the file in that folder. Without one Cloudinary makes one up.
export const uploadToCloudinaryWithRetry = async (buffer: Buffer, folder = 'findasale', maxRetries = 3, name?: string): Promise<CloudinaryUrls> => {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await uploadToCloudinary(buffer, folder, name);
    } catch (err: any) {
      const is420 = err?.http_code === 420 || err?.status === 420;
      if (is420 && attempt < maxRetries) {
        const delay = 1000 * Math.pow(2, attempt); // 1s, 2s, 4s
        console.warn(`[cloudinary] Rate limited (420), retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Cloudinary upload failed after max retries');
};

// Also tracks bandwidth usage (#105)
// P1 SECURITY FIX: Validates magic bytes before upload, resource_type restricted to 'image'
const uploadToCloudinary = (buffer: Buffer, folder = 'findasale', name?: string): Promise<CloudinaryUrls> =>
  new Promise((resolve, reject) => {
    // P1 SECURITY FIX: Server-side file signature validation (magic bytes check)
    if (!validateImageMagicBytes(buffer)) {
      return reject(new Error('Invalid image file: magic bytes validation failed. File may not be a valid image.'));
    }

    // The stored file is served from a public URL, so it goes up without its embedded metadata (location, camera and
    // owner details). Orientation and capture time survive; see utils/imageMetadata.ts.
    const publicImage = prepareImageForPublicUpload(buffer);

    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'image', // P1 SECURITY FIX: Restrict to 'image' instead of 'auto' to prevent non-image uploads
        folder,
        ...(name ? { public_id: name } : {}),
        ...publicImage.uploadOptions,
        // Note: aws_rek_tagging removed — requires paid Cloudinary add-on, caused 420 on all uploads
        // Note: not using eager transforms — transformation URLs are generated on-the-fly
        // from the original URL to ensure public_id is always preserved
      },
      async (error, result) => {
        if (error || !result) return reject(error ?? new Error('No result from Cloudinary'));

        // Note: NSFW check via aws_rek_tagging removed (add-on not active — caused 420 on every upload)

        // Track Cloudinary serve for bandwidth monitoring (#105)
        // Use original URL only — avoid eager transformation URLs which may be incomplete
        trackCloudinaryServe(); // original

        const originalUrl = result.secure_url;

        // Helper to insert transformation before /upload/ in the URL
        // NOTE: This logic is duplicated in @findasale/shared → cloudinaryUtils.insertCloudinaryTransform
        // Once shared is properly set up as a workspace dependency, this should be imported from there
        const insertTransform = (url: string, transform: string): string => {
          const uploadIdx = url.indexOf('/upload/');
          if (uploadIdx === -1) return url;
          return url.slice(0, uploadIdx + 8) + transform + '/' + url.slice(uploadIdx + 8);
        };

        resolve({
          original: originalUrl,
          // Generate transformation URLs on-the-fly from original to ensure public_id is preserved
          thumbnail: insertTransform(originalUrl, 'w_200,h_200,c_fill,g_auto,q_60,f_webp'),
          optimized: insertTransform(originalUrl, 'w_800,c_limit,q_auto,f_webp'),
          full: insertTransform(originalUrl, 'w_1600,c_limit,q_auto:good,f_webp'),
        });
      }
    );
    stream.end(publicImage.buffer);
  });

// Backward-compat helper — returns just the original URL (used by legacy endpoints)
const uploadToCloudinarySimple = (buffer: Buffer, folder = 'findasale'): Promise<string> =>
  uploadToCloudinary(buffer, folder).then(urls => urls.original).catch((err: unknown) => { console.error('[upload] Cloudinary async upload failed:', err); throw err; });

// POST /api/upload/sale-photos — up to 20 images, returns { urls: string[] }
export const uploadSalePhotos = async (req: Request, res: Response): Promise<void> => {
  try {
    const files = req.files as Express.Multer.File[];
    if (!files || files.length === 0) {
      res.status(400).json({ message: 'No files provided' });
      return;
    }

    // H2: Promise.allSettled so a partial batch failure doesn't drop the whole upload
    const results = await Promise.allSettled(
      files.map(f => uploadToCloudinary(f.buffer))
    );

    const urls: string[] = [];
    const imageVariants: CloudinaryUrls[] = [];
    const partialErrors: string[] = [];
    let nsfwDetected = false;

    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        urls.push(r.value.original); // backward-compat: flat URL array
        imageVariants.push(r.value);
      } else {
        const reason = r.reason as any;
        if (reason?.code === 'NSFW_DETECTED') {
          nsfwDetected = true;
          partialErrors.push(`File ${i + 1}: ${reason.message}`);
        } else {
          partialErrors.push(`File ${i + 1}: ${(reason as Error)?.message ?? 'upload failed'}`);
        }
      }
    });

    // If NSFW detected, return early with specific error
    if (nsfwDetected) {
      res.status(400).json({
        error: 'NSFW_DETECTED',
        message: 'One or more images were rejected for policy violation',
        partialErrors,
      });
      return;
    }

    // P0-1: Validate that all returned URLs are non-empty strings
    const invalidUrls = imageVariants
      .map((variant, idx) => variant.original)
      .filter((url, idx) => !url || typeof url !== 'string')
      .length;

    if (invalidUrls > 0) {
      const errorCount = partialErrors.length + invalidUrls;
      res.status(500).json({ message: `Upload failed for ${errorCount} file${errorCount !== 1 ? 's' : ''}`,
        partialErrors: [...partialErrors, `${invalidUrls} file${invalidUrls !== 1 ? 's' : ''} uploaded but returned invalid URLs`],
      });
      return;
    }

    res.json({ urls, imageVariants, ...(partialErrors.length ? { partialErrors } : {}) });
  } catch (error) {
    console.error('uploadSalePhotos error:', error);
    res.status(500).json({ message: 'Upload failed' });
  }
};

// POST /api/upload/item-photo — single image, returns { url: string }
export const uploadItemPhoto = async (req: Request, res: Response): Promise<void> => {
  try {
    const file = req.file;
    if (!file) {
      res.status(400).json({ message: 'No file provided' });
      return;
    }

    const urls = await uploadToCloudinary(file.buffer);
    res.json({ url: urls.original, imageVariants: urls });
  } catch (error) {
    console.error('uploadItemPhoto error:', error);
    res.status(500).json({ message: 'Upload failed' });
  }
};

// ── rapid-batch analysis helpers (2026-09-29) ─────────────────────────────────────────────────────
const RAPID_BATCH_AI_CONCURRENCY = 3; // photos analyzed in parallel per request
const RAPID_BATCH_AI_PER_PHOTO_MS = 40_000; // bounded wait per photo (cloud AI + Ollama fallback)
const RAPID_BATCH_AI_DEADLINE_MS = 90_000; // hard overall ceiling for the whole request

const OLLAMA_JSON_PROMPT = `You are a secondary-sale pricing assistant (estate sales, yard sales, auctions, flea markets, consignment). Look at this image and respond with ONLY valid JSON (no markdown, no explanation) in this exact format:
{
  "title": "short descriptive item title",
  "description": "1-2 sentence description mentioning condition and notable features",
  "category": "one of: Furniture, Electronics, Clothing, Books, Kitchenware, Tools, Art, Jewelry, Toys, Sports, Collectibles, Other",
  "condition": "one of: NEW, USED, REFURBISHED, PARTS_OR_REPAIR",
  "suggestedPrice": 12.50
}`;

/** Resolve with { timedOut: true } instead of waiting forever; never rejects. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<{ timedOut: boolean; value: T | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p.then(value => ({ timedOut: false, value })),
      new Promise<{ timedOut: boolean; value: T | null }>(resolve => {
        timer = setTimeout(() => resolve({ timedOut: true, value: null }), ms);
      }),
    ]);
  } catch {
    return { timedOut: false, value: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * One photo through the paid chain: Cloud AI (Vision + Haiku) then Ollama fallback. Returns the tags
 * or null when every provider failed. Never throws.
 */
async function analyzeBufferForUpload(buffer: Buffer, mimeType: string, useCloudAI: boolean): Promise<Record<string, unknown> | null> {
  if (useCloudAI) {
    try {
      const cloud = (await analyzeItemImage(buffer, mimeType)) as Record<string, unknown> | null;
      if (cloud) return cloud;
    } catch {
      // Cloud AI failed: fall through to Ollama
    }
  }
  try {
    const base64Image = buffer.toString('base64');
    let catalogMatchContext = '';
    if (isCatalogMatchEnabled()) {
      try {
        catalogMatchContext = buildCatalogMatchContext(await findCatalogMatches(buffer, mimeType));
      } catch {
        // catalog match best-effort
      }
    }
    let ebayMatchContext = '';
    try {
      ebayMatchContext = buildEbayMatchContext(await getEbayImageMatch(base64Image));
    } catch { /* eBay image-search best-effort */ }
    const aiResponse = await axios.post(
      `${OLLAMA_URL}/api/generate`,
      { model: OLLAMA_VISION_MODEL, prompt: OLLAMA_JSON_PROMPT + catalogMatchContext + ebayMatchContext, images: [base64Image], stream: false },
      { timeout: 35000 }
    );
    const raw = String(aiResponse.data?.response ?? '').replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null; // AI unavailable: organizer fills in manually
  }
}

// POST /api/upload/rapid-batch — CB1: upload + AI analyze in one call
// Cloud AI (Google Vision + Claude Haiku) with Ollama fallback.
// Accepts up to MAX_RAPID_BATCH_FILES images. Returns { results: Array<{ index, cloudinaryUrl, imageVariants, ai, aiStatus, error? }>, smartTagsUsed }
// The paid analysis is awaited (bounded) so the tags the organizer paid for are in the response.
export const rapidBatchUpload = async (req: Request, res: Response): Promise<void> => {
  try {
    // Fail closed: this handler spends Vision + Haiku + eBay image-search money, so it must only run
    // behind organizerAiGate (organizer role, sale ownership, monthly Smart-tag quota). See routes/upload.ts.
    const gate = getAiGate(res);
    if (!gate) {
      res.status(403).json({ message: 'Smart tagging access could not be verified.' });
      return;
    }

    const files = req.files as Express.Multer.File[];
    if (!files || files.length === 0) {
      res.status(400).json({ message: 'No files provided' });
      return;
    }
    if (files.length > MAX_RAPID_BATCH_FILES) {
      res.status(400).json({ message: `Maximum ${MAX_RAPID_BATCH_FILES} photos per batch.` });
      return;
    }

    const useCloudAI = isCloudAIAvailable();

    // 2026-09-29 (review finding): the paid analysis used to run in setImmediate and the call returned
    // ai:null, so the organizer paid for tags they never received. The analysis is now AWAITED under a
    // bounded per-photo timeout + overall deadline and the tags come back in the response. The gate
    // reserved files.length Smart tags atomically; we keep one per photo that actually produced tags
    // (or timed out, where the paid work may have happened) and refund the rest via gate.settle().
    let spent = 0;
    try {
      // Step 1: upload every photo to Cloudinary (multi-res).
      const uploads = await Promise.allSettled(files.map(file => uploadToCloudinary(file.buffer)));

      // Step 2: analyze the uploaded photos with bounded concurrency and a hard overall deadline.
      const aiByIndex = new Map<number, { ai: Record<string, unknown> | null; status: 'ok' | 'unavailable' | 'timeout' | 'skipped' }>();
      const toAnalyze = files.map((_, i) => i).filter(i => uploads[i].status === 'fulfilled');
      const deadline = Date.now() + RAPID_BATCH_AI_DEADLINE_MS;
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < toAnalyze.length) {
          const index = toAnalyze[cursor++];
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 500) {
            aiByIndex.set(index, { ai: null, status: 'skipped' });
            continue;
          }
          const file = files[index];
          const mimeType = (file.mimetype as string) || 'image/jpeg';
          const outcome = await withTimeout(
            analyzeBufferForUpload(file.buffer, mimeType, useCloudAI),
            Math.min(RAPID_BATCH_AI_PER_PHOTO_MS, remainingMs)
          );
          if (outcome.timedOut) {
            spent += 1; // the paid call may have been made; do not refund a timeout
            aiByIndex.set(index, { ai: null, status: 'timeout' });
          } else if (outcome.value) {
            spent += 1;
            aiByIndex.set(index, { ai: outcome.value, status: 'ok' });
          } else {
            aiByIndex.set(index, { ai: null, status: 'unavailable' });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(RAPID_BATCH_AI_CONCURRENCY, toAnalyze.length) }, () => worker()));

      const output = uploads.map((r, i) => {
        if (r.status === 'fulfilled') {
          const a = aiByIndex.get(i);
          return {
            index: i,
            cloudinaryUrl: r.value.original,
            imageVariants: r.value,
            ai: a?.ai ?? null,
            aiStatus: a?.status ?? 'skipped',
          };
        }
        return { index: i, cloudinaryUrl: null, ai: null, aiStatus: 'skipped' as const, error: (r.reason as Error)?.message ?? 'Failed' };
      });

      await gate.settle(spent);
      res.json({ results: output, smartTagsUsed: spent });
      return;
    } finally {
      // Any throw above (before settle ran) refunds everything that was not spent.
      await gate.settle(spent);
    }
  } catch (error) {
    console.error('rapidBatchUpload error:', error);
    res.status(500).json({ message: 'Batch processing failed' });
  }
};

// POST /api/upload/analyze-photo — CB1: Cloud AI (Google Vision + Claude Haiku) with Ollama fallback
// Returns { title, description, category, condition, suggestedPrice }
export const analyzePhotoWithAI = async (req: Request, res: Response): Promise<void> => {
  try {
    // Fail closed: only runs behind organizerAiGate (organizer role, sale ownership, monthly quota).
    const gate = getAiGate(res);
    if (!gate) {
      res.status(403).json({ message: 'Smart tagging access could not be verified.' });
      return;
    }

    const file = req.file;
    if (!file) {
      res.status(400).json({ message: 'No file provided' });
      return;
    }

    const mimeType = (file.mimetype as string) || 'image/jpeg';

    // ── Cloud AI path (CB1): Google Vision + Claude Haiku ─────────────────────
    if (isCloudAIAvailable()) {
      try {
        const result = await analyzeItemImage(file.buffer, mimeType);
        if (result) {
          await gate.settle(1); // keep the atomically reserved tag
          res.json(result);
          return;
        }
      } catch (cloudErr: any) {
        // Cloud AI failed — fall through to Ollama
        console.error('Cloud AI error, falling back to Ollama:', cloudErr?.message);
      }
    }

    // ── Ollama fallback ────────────────────────────────────────────────────────
    const base64Image = file.buffer.toString('base64');

    const prompt = `You are a secondary-sale pricing assistant (estate sales, yard sales, auctions, flea markets, consignment). Look at this image and respond with ONLY valid JSON (no markdown, no explanation) in this exact format:
{
  "title": "short descriptive item title",
  "description": "1-2 sentence description mentioning condition and notable features",
  "category": "one of: Furniture, Electronics, Clothing, Books, Kitchenware, Tools, Art, Jewelry, Toys, Sports, Collectibles, Other",
  "condition": "one of: NEW, USED, REFURBISHED, PARTS_OR_REPAIR",
  "suggestedPrice": 12.50
}`;

    // ADR 2026-07-01 §6: catalog-match evidence in the Ollama fallback prompt too.
    // Best-effort — never blocks the fallback path if the embedding service is down.
    let catalogMatchContext = '';
    if (isCatalogMatchEnabled()) {
      try {
        const matches = await findCatalogMatches(file.buffer, mimeType);
        catalogMatchContext = buildCatalogMatchContext(matches);
      } catch {
        // catalog match best-effort — proceed without it
      }
    }

    let ebayMatchContext = '';
    try {
      ebayMatchContext = buildEbayMatchContext(await getEbayImageMatch(base64Image));
    } catch { /* eBay image-search best-effort (ADR-ebay-searchbyimage-tagging-2026-07-02) */ }
    const response = await axios.post(
      `${OLLAMA_URL}/api/generate`,
      { model: OLLAMA_VISION_MODEL, prompt: prompt + catalogMatchContext + ebayMatchContext, images: [base64Image], stream: false },
      { timeout: 30000 }
    );

    let parsed: Record<string, unknown>;
    try {
      const raw = response.data.response.replace(/```json\n?|\n?```/g, '').trim();
      parsed = JSON.parse(raw);
    } catch {
      res.status(422).json({ message: "Couldn't read that response. Please try again.", raw: response.data.response });
      return;
    }

    await gate.settle(1); // keep the atomically reserved tag
    res.json(parsed);
  } catch (error: any) {
    if (error.code === 'ECONNREFUSED') {
      res.status(503).json({ message: 'Smart tagging service unavailable' });
    } else if (error.code === 'ETIMEDOUT' || error.message?.includes('timeout')) {
      res.status(504).json({ message: 'Smart tagging timed out. Please try again.' });
    } else {
      console.error('analyzePhotoWithAI error:', error);
      res.status(500).json({ message: 'Photo analysis failed' });
    }
  }
};

/** `photoUrl` is the captured photo itself, wherever it is on the item now, and null once it is not on it any more. */
const itemOfCapture = (item: CapturedItem) => ({
  itemId: item.id,
  status: 'DRAFT',
  photoUrl: item.photoUrls.find((url) => isCapturedPhoto(url, item.id)) ?? null,
});

/** An upload nothing refers to. Best effort, like every other image clean-up. */
const destroyUnusedUpload = async (photoUrl: string): Promise<void> => {
  const publicId = platformPublicIdFromUrl(photoUrl);
  if (!publicId) return;
  await cloudinary.uploader
    .destroy(publicId)
    .catch((err: unknown) => console.warn('[rapidfire] Could not delete an unused upload:', err));
};

// POST /api/upload/rapidfire/take-back { saleId, captureId }
// For a photo that was sent to /rapidfire without an answer coming back: is there an item from it? Also stops an upload
// of it that is still running. Returns { itemId, photoUrl } or { itemId: null }. photoUrl is null if the item is there
// without the photo.
export const takeBackRapidfire = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { saleId, captureId } = req.body ?? {};
    if (!req.user || typeof saleId !== 'string' || !isCaptureId(captureId)) {
      res.status(400).json({ message: 'saleId and captureId are required' });
      return;
    }
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      select: { organizer: { select: { id: true, userId: true } } },
    });
    if (!sale || sale.organizer.userId !== req.user.id) {
      res.status(404).json({ message: 'Sale not found' });
      return;
    }
    const itemId = capturedItemId(sale.organizer.id, saleId, captureId);
    await markTakenBack(itemId);
    const item = await findCapturedItem(itemId);
    res.json(item ? itemOfCapture(item) : { itemId: null });
  } catch (error) {
    console.error('[rapidfire] takeBackRapidfire error:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// POST /api/upload/rapidfire — Phase 2A: Single image upload for Rapidfire Mode
// Accepts { saleId: string, imageBase64: string } OR multipart form
// Creates DRAFT Item immediately, queues background AI processing
// With a captureId (made on the device, one per photo) a repeat returns the first item instead of making another one.
// POST /api/upload/rapidfire/capture is the same route. Servers from before the captureId don't have it, so a photo sent
// there again and again never makes a second item.
// Returns { itemId, status: 'DRAFT' }
export const uploadRapidfire = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      res.status(403).json({ message: 'Organizer access required' });
      return;
    }

    const { saleId, consignorId, captureId } = req.body;
    const file = req.file;

    if (!saleId) {
      res.status(400).json({ message: 'saleId is required' });
      return;
    }

    if (!file) {
      res.status(400).json({ message: 'No image provided' });
      return;
    }

    // Verify sale exists and belongs to organizer
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      include: {
        organizer: { select: { id: true, userId: true, subscriptionTier: true } }
      }
    });

    if (!sale || sale.deletedAt) {
      res.status(404).json({ message: 'Sale not found' });
      return;
    }

    if (sale.organizer.userId !== req.user.id) {
      res.status(403).json({ message: 'Not your sale' });
      return;
    }

    // Older app versions send no captureId. An empty or odd one would make different photos share an item.
    if (captureId !== undefined && !isCaptureId(captureId)) {
      res.status(400).json({ message: 'Invalid captureId' });
      return;
    }
    const captured = captureId === undefined ? null : capturedItemId(sale.organizer.id, saleId, captureId);
    const goneAnswer = () => res.status(410).json({ code: 'ITEM_DELETED', message: 'This photo or its item was deleted.' });
    if (captured) {
      const existing = await findCapturedItem(captured);
      if (existing) {
        res.json(itemOfCapture(existing));
        return;
      }
      if ((await isTakenBack(captured)) || (await wasDeleted(captured))) {
        goneAnswer();
        return;
      }
    }

    // Smart-tag metering (2026-09-29): the background job (jobs/processRapidDraft.ts) calls the paid
    // vision model, so it is metered like analyze-photo. Capture itself is never blocked by an
    // exhausted quota (the photo still lands as a DRAFT the organizer can fill in by hand; the job
    // skips the paid call and advances the item to PENDING_REVIEW). We only tell the client so it can
    // show the upgrade prompt. Best-effort: a quota lookup failure must not block capture, because the
    // job re-checks before spending anything.
    let aiQuota: { exceeded: boolean; remaining: number | null; limit: number | null } | undefined;
    try {
      // sale.id: a paid $9.99 a-la-carte sale also has its own 500 auto tags (lib/saleProFeatures.ts).
      const q = await checkAiTagQuota(sale.organizer.id, resolveTier(sale.organizer.subscriptionTier), sale.id);
      aiQuota = {
        exceeded: q.exceeded,
        remaining: Number.isFinite(q.remaining) ? q.remaining : null,
        limit: Number.isFinite(q.limit) ? q.limit : null,
      };
    } catch (quotaErr) {
      console.warn('[rapidfire] Smart-tag quota lookup failed (capture continues):', quotaErr instanceof Error ? quotaErr.message : quotaErr);
    }

    // Consignor-scoped rapid capture (Feature #309/#70 follow-up, 2026-09-25): mirrors
    // itemController.createItem's consignorId resolution -- TEAMS-gated and scoped to this
    // organizer's own workspace so a client can never attribute a captured item to another
    // organizer's consignor. See packages/frontend/pages/organizer/consignors.tsx (session
    // entry point) and add-items/[saleId].tsx (carries consignorId through each capture).
    let resolvedConsignorId: string | null = null;
    if (consignorId) {
      if (sale.organizer.subscriptionTier !== 'TEAMS') {
        res.status(403).json({ message: 'TEAMS subscription required to attach a consignor.' });
        return;
      }
      const consignorWorkspace = await prisma.organizerWorkspace.findFirst({ where: { ownerId: sale.organizer.id } });
      const matchedConsignor = consignorWorkspace
        ? await prisma.consignor.findFirst({ where: { id: consignorId, workspaceId: consignorWorkspace.id } })
        : null;
      if (!matchedConsignor) {
        res.status(404).json({ message: 'Consignor not found.' });
        return;
      }
      resolvedConsignorId = matchedConsignor.id;
    }

    // Upload image to Cloudinary (with retry for 420 rate limits from rapid-fire bursts)
    let photoUrl: string;
    try {
      const urls = await uploadToCloudinaryWithRetry(file.buffer, undefined, undefined, captured ? capturedPhotoName(captured) : undefined);
      photoUrl = urls.original;
    } catch (uploadErr) {
      console.error('[rapidfire] Cloudinary upload failed:', uploadErr);
      res.status(500).json({ message: 'Image upload failed' });
      return;
    }

    // Create DRAFT Item with minimal required fields
    const autoEnhanced = req.body.autoEnhanced === true || req.body.autoEnhanced === 'true';
    const consignorTermsId = resolvedConsignorId ? await ensureCurrentTermsId(prisma, resolvedConsignorId) : undefined;
    const create = () => prisma.item.create({
      data: {
        ...(captured ? { id: captured } : {}),
        saleId,
        organizerId: sale.organizerId,
        title: 'Untitled Item',
        photoUrls: [photoUrl],
        draftStatus: 'DRAFT',
        status: 'AVAILABLE',
        embedding: [],
        listingType: 'FIXED',
        isActive: true,
        autoEnhanced,
        consignorId: resolvedConsignorId,
        ...(consignorTermsId ? { consignorTermsId } : {}),
      }
    });
    const { row: item, created } = captured
      ? await createOrFindExisting<CapturedItem>(create, () => findCapturedItem(captured))
      : { row: await create(), created: true };
    if (!created) {
      // The first try was still running when this one came in, and finished before it.
      await destroyUnusedUpload(photoUrl);
      res.json(itemOfCapture(item));
      return;
    }
    if (captured && (await isTakenBack(captured))) {
      // Retake or Delete came while this was uploading. Nobody has seen the item yet.
      await prisma.item.delete({ where: { id: item.id } });
      await destroyUnusedUpload(photoUrl);
      goneAnswer();
      return;
    }

    // #319/#325/#328: Sync Photo table — fire-and-forget, never blocks response
    prisma.photo.create({
      data: {
        itemId: item.id,
        url: photoUrl,
        isPrimary: true,
        orderIndex: 0,
      },
    }).catch(err => console.warn('[Photo sync] create failed on uploadRapidfire:', err));

    // Debounce: start AI trigger timer (4.5s window for user to add more photos via "+")
    resetRapidDraftDebounce(item.id);

    // Return immediately with itemId and DRAFT status
    res.status(201).json({
      itemId: item.id,
      status: 'DRAFT',
      photoUrl,
      ...(aiQuota ? { aiQuota } : {}),
      ...(aiQuota?.exceeded
        ? { code: 'AI_QUOTA_EXCEEDED', message: 'Monthly Smart tagging limit reached. Your photo was saved; fill in the details by hand or upgrade to keep Smart tagging.' }
        : {}),
    });
  } catch (error) {
    console.error('[rapidfire] uploadRapidfire error:', error);
    res.status(500).json({ message: 'Upload failed' });
  }
};
