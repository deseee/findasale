/**
 * Add Items Detail Page
 *
 * Tabs:
 * - Manual Entry: standard form + photo upload
 * - Camera (auto-tag: one item): capture → auto-fill → review or auto-create
 * - Batch (auto-tag: multiple): SmartInventoryUpload for bulk photo processing
 * - CSV: modal trigger
 *
 * Phase 3 additions (Camera Workflow v2):
 * - autoEnhanceImage: Canvas brightness+saturation correction (non-blocking)
 * - cropTo4x3: Center crop to 4:3 aspect ratio
 * - checkImageQuality: Detect dark images for retake toast
 * - Rapidfire pipeline: capture → enhance → crop → quality check → upload
 * - Person check: runs beside the pipeline on the organizer's device (hooks/usePersonCheck), never holds it up
 * - Retake toast for dark images
 * - Pre-capture quality hint on viewfinder
 *
 * Session 132 fixes:
 * - Removed Qty column from item list (quantity not in Prisma schema)
 * - Removed Quantity input from manual entry form
 * - Fixed bulk update URL: /items/bulk (was /items/bulk-update: silent 404)
 * - Restored Camera tab: wired RapidCapture with auto-analysis flow
 * - Camera: capture → upload → auto-analyze → pre-fill manual form → review
 * - maxPhotos=5 per camera session (one-item-at-a-time flow)
 */

import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import NextImage from 'next/image';
import { useRouter } from 'next/router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import * as Sentry from '@sentry/nextjs';
import axios from 'axios';
import api, { postWithRetry } from '../../../lib/api';
import { CameraPhoto, currentQualityReview, enqueueQualityReview, heldPhotos, photosAfterAnswer, removeQualityReview, QualityReviewEntry } from '../../../lib/qualityReviewQueue';
import { getItemImageUrl } from '../../../lib/imageUtils';
import { computeCropRect } from '../../../lib/cropGeometry';
import CSVImportModal from '../../../components/CSVImportModal';
import SmartInventoryUpload from '../../../components/SmartInventoryUpload';
import { useAuth } from '../../../components/AuthContext';
import { useToast } from '../../../components/ToastContext';
import { useOrganizerTier } from '../../../hooks/useOrganizerTier';
import { useConsignmentMinimumCents } from '../../../hooks/useWorkspaceSettings';
import { useFeedbackSurvey } from '../../../hooks/useFeedbackSurvey';
import Head from 'next/head';
import Link from 'next/link';
import Skeleton from '../../../components/Skeleton';
import RapidCapture from '../../../components/RapidCapture';
import PersonNotice from '../../../components/PersonNotice';
import { usePersonCheck } from '../../../hooks/usePersonCheck';
import { inTurn, PhotoLedger, takeBackPhoto, urlsByFile } from '../../../lib/personCheck/takeBack';
import { useLeaveWarning } from '../../../hooks/useLeaveWarning';
import { waitUnlessHeld } from '../../../lib/waitUnlessHeld';
import PreviewModal from '../../../components/camera/PreviewModal';
import ConfirmDialog from '../../../components/ConfirmDialog';
import VerifyEmailToPublishBanner from '../../../components/VerifyEmailToPublishBanner'; // 2026-10-23: verify to publish, add items freely
import { useUploadQueue } from '../../../hooks/useUploadQueue';
import { useVoiceInput } from '../../../hooks/useVoiceInput';
import BulkConfirmModal from '../../../components/BulkConfirmModal';
import BulkPhotoModal from '../../../components/BulkPhotoModal';
import BulkTagModal from '../../../components/BulkTagModal';
import BulkActionDropdown from '../../../components/BulkActionDropdown';
import BulkCategoryModal from '../../../components/BulkCategoryModal';
import BulkConsignorModal from '../../../components/BulkConsignorModal';
import BulkPublishConfirmModal from '../../../components/BulkPublishConfirmModal';
import ConsignorSearchSelect from '../../../components/ConsignorSearchSelect';
import BulkStatusModal, { OffPlatformFields } from '../../../components/BulkStatusModal';
import SoldDetails from '../../../components/SoldDetails';
import UnmatchedSales from '../../../components/UnmatchedSales';
import { hasReturns, hasSales, liveChannels } from '../../../lib/soldDetails';
import { useOffPlatformUsage, markItemSoldOffPlatform, MarkSoldOffPlatformPayload } from '../../../hooks/useOffPlatformSales';
import BulkPriceModal from '../../../components/BulkPriceModal';
import { ItemFormSheet } from '../../../components/itemForm/ItemFormSheet';
import { CANONICAL_CONDITIONS, CANONICAL_CONDITION_LABELS } from '../../../lib/conditionModel';
import {
  EBAY_FAILED_BADGE_ARIA_LABEL,
  EBAY_FAILED_BADGE_TEXT,
  buildConditionPutFields,
  buildRowConditionState,
  rowGradeOptions,
  showEbayFailedBadge,
  needsInfoChipText,
  showRowGradePicker,
} from '../../../lib/addItemsRow';
import {
  getCrosslistBlockers,
  matchesCrosslistFilter,
  countCrosslistBlockers,
  CrosslistFilter,
  WEIGHT_BADGE_TEXT,
  WEIGHT_BADGE_TITLE,
  DIMENSIONS_BADGE_TEXT,
  DIMENSIONS_BADGE_TITLE,
  PICKUP_BADGE_TEXT,
  PICKUP_BADGE_TITLE,
  DONT_LIST_BADGE_TEXT,
  DONT_LIST_BADGE_TITLE,
  ONE_OFF_KIT_BADGE_TEXT,
  ONE_OFF_KIT_BADGE_TITLE,
} from '../../../lib/crosslistBlockers';
import BulkOperationErrorModal from '../../../components/BulkOperationErrorModal';
import ReopenSaleDialog from '../../../components/ReopenSaleDialog'; // reopen-sale (2026-10-10): "Mark available again" for a cancelled marketplace sale
import { canOfferReopen } from '../../../hooks/useReopenSale';
import ValuationWidget from '../../../components/ValuationWidget';
import { decodeHtmlEntities } from '../../../utils/textUtils';
import VoiceTagButton from '../../../components/VoiceTagButton'; // Feature #42: Voice-to-Tag
import BountyMatchModal from '../../../components/BountyMatchModal';
import EbayCategoryPicker from '../../../components/EbayCategoryPicker';
import { ShippingNetPreview } from '../../../components/ShippingNetPreview'; // ADR-103 Phase 5 (2026-09-03)
import CardConditionConfirm from '../../../components/cardRecord/CardConditionConfirm'; // trading card condition (NM/LP/MP/HP/DMG), one-tap confirm
import { showCardCondition } from '../../../lib/cardConditionVisibility';
import { inStockFromItem, parseInStockText } from '../../../lib/buildItemSavePayload';
import { dollarsToCents, reverseAuctionFields, reverseAuctionProblem } from '../../../lib/reverseAuction';
import AddKitButton from '../../../components/AddKitButton'; // kits: make a kit, then edit it on the item edit page
import BulkLotsLink from '../../../components/BulkLotsLink'; // ADR-136 (#659): link to bulk lots, rendered only when the feature is on
import PriceBookLink from '../../../components/priceBook/PriceBookLink'; // ADR-140 (B8): link to the price book, rendered only when it is on
import TcgplayerSyncLink from '../../../components/TcgplayerSyncLink'; // ADR-137 (#660): link to TCGplayer sync, rendered only when the feature is on
import CardScanLink from '../../../components/cardScan/CardScanLink'; // ADR-138 (B7): link to Scan cards, rendered only when scanning is on

// Feature flag: hides "Enhance All" button until backend endpoint exists.
// Set NEXT_PUBLIC_ENABLE_ENHANCE_ALL=true to enable.
const ENHANCE_ALL_ENABLED = process.env.NEXT_PUBLIC_ENABLE_ENHANCE_ALL === 'true';

/**
 * Phase 3: On-Device Image Processing Utilities
 */

// Bug fix (2026-07-03): rapidfire captures were failing with a generic "Photo failed:
// Upload failed" toast. Confirmed via direct testing against the live site: the /api/*
// proxy (Vercel serverless function) has a hard, non-configurable ~4.5MB request body
// cap (FUNCTION_PAYLOAD_TOO_LARGE / HTTP 413) -- same limit already found and fixed on
// the create-sale Step 3 upload. This pipeline requests getUserMedia at
// { width: { ideal: 1920 }, height: { ideal: 1440 } } (RapidCapture.tsx), but "ideal" is
// only a hint -- browsers (iOS Safari in particular) don't always honor it, and
// autoEnhanceImage/cropTo4x3 both re-encoded at whatever resolution the canvas actually
// received (img.width/img.height, uncapped), so a device that delivered its native
// higher-res stream could produce a JPEG north of the platform's ceiling. Since Vercel's
// 413 response isn't JSON, that failure fell through to the generic fallback message
// instead of surfacing anything useful. Capping the working resolution here guarantees
// every upload stays well under the limit regardless of what the camera actually
// delivered, rather than depending on a browser hint that isn't guaranteed.
const MAX_CAPTURE_DIMENSION = 1920;

async function autoEnhanceImage(blob: Blob): Promise<{ blob: Blob; enhanced: boolean }> {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > MAX_CAPTURE_DIMENSION || height > MAX_CAPTURE_DIMENSION) {
          const scale = MAX_CAPTURE_DIMENSION / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, width, height);
        const offscreen = document.createElement('canvas');
        offscreen.width = width;
        offscreen.height = height;
        const octx = offscreen.getContext('2d')!;
        octx.filter = 'brightness(1.15) saturate(1.1)';
        octx.drawImage(img, 0, 0, width, height);
        URL.revokeObjectURL(url);
        offscreen.toBlob((enhanced) => {
          resolve({ blob: enhanced || blob, enhanced: !!enhanced });
        }, 'image/jpeg', 0.92);
      } catch {
        URL.revokeObjectURL(url);
        resolve({ blob, enhanced: false });
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ blob, enhanced: false });
    };
    img.src = url;
  });
}

// Bug fix (2026-07-03): "additional photos" (regular-mode multi-photo items, appended
// below) skip autoEnhanceImage/cropTo4x3 entirely by design -- they upload the raw
// capture blob untouched. That path had zero size protection, so it shared the exact
// same FUNCTION_PAYLOAD_TOO_LARGE risk fixed above, just with no processing to fix it
// inside. Dimension-cap only (no filter, no crop) -- deliberately does not change the
// visual treatment those photos already skip.
async function capImageDimensions(blob: Blob): Promise<Blob> {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width <= MAX_CAPTURE_DIMENSION && height <= MAX_CAPTURE_DIMENSION) {
          URL.revokeObjectURL(url);
          resolve(blob); // already small enough -- avoid a pointless re-encode
          return;
        }
        const scale = MAX_CAPTURE_DIMENSION / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, width, height);
        URL.revokeObjectURL(url);
        canvas.toBlob((resized) => resolve(resized || blob), 'image/jpeg', 0.92);
      } catch {
        URL.revokeObjectURL(url);
        resolve(blob);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(blob);
    };
    img.src = url;
  });
}

async function cropTo4x3(blob: Blob): Promise<Blob> {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      try {
        // Bug fix (2026-08-11): this used to force EVERY photo into a 4:3 LANDSCAPE
        // box regardless of how it was actually shot. A portrait-oriented capture (phone
        // held vertically -- img.height > img.width) run through a fixed 4:3 landscape
        // target crops away the majority of the frame's height to force it into a wide
        // shape, destroying the subject. Confirmed live (Patrick, 2026-08-11): a Contigo
        // mug item's cover photo shot vertically came back as an unrecognizable close-up
        // strip; a companion shot of the same item taken with the phone turned horizontal
        // came through basically fine. Target ratio now matches the SOURCE's own
        // orientation -- 4:3 for landscape/square sources, 3:4 for portrait sources -- so
        // the crop still trims a photo to a consistent-ish ratio for card/grid display,
        // but never flips the subject's actual shape to force it into the wrong box.
        // Bug fix (2026-08-11, round 3): crop-rect math moved to the shared
        // computeCropRect() in lib/cropGeometry.ts so the RapidCapture live guide
        // overlay and this real crop can never drift apart again -- same formula,
        // single source of truth. Behavior here is unchanged.
        const { sx, sy, sw, sh } = computeCropRect(img.width, img.height);
        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        URL.revokeObjectURL(url);
        canvas.toBlob((cropped) => resolve(cropped || blob), 'image/jpeg', 0.92);
      } catch {
        URL.revokeObjectURL(url);
        resolve(blob);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(blob);
    };
    img.src = url;
  });
}

type LightingTier = 1 | 2 | 3;

interface ImageQualityResult {
  tier: LightingTier;
  avgBrightness: number; // 0-100 normalized
  reason: 'good' | 'soft' | 'overexposed' | 'dark';
}

async function checkImageQuality(blob: Blob): Promise<ImageQualityResult> {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const sampleSize = 64;
      canvas.width = sampleSize;
      canvas.height = sampleSize;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, sampleSize, sampleSize);
      URL.revokeObjectURL(url);
      const data = ctx.getImageData(0, 0, sampleSize, sampleSize).data;
      let total = 0;
      for (let i = 0; i < data.length; i += 4) {
        total += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      }
      const avgRaw = total / (sampleSize * sampleSize);
      // Normalize 0-255 to 0-100
      const avgNormalized = (avgRaw / 255) * 100;

      // Determine tier and reason
      let tier: LightingTier = 1;
      let reason: 'good' | 'soft' | 'overexposed' | 'dark' = 'good';

      if (avgNormalized < 15) {
        tier = 3;
        reason = 'dark';
      } else if (avgNormalized > 97) {
        tier = 2;
        reason = 'overexposed';
      } else if (avgNormalized >= 15 && avgNormalized < 25) {
        tier = 2;
        reason = 'soft';
      } else {
        tier = 1;
        reason = 'good';
      }

      resolve({ tier, avgBrightness: avgNormalized, reason });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ tier: 1, avgBrightness: 50, reason: 'good' });
    };
    img.src = url;
  });
}

/** Why an upload failed, in words for the organizer. */
function uploadErrorMessage(err: any): string {
  if (err.response?.status === 429) {
    const retryAfter = err.response.headers['retry-after'];
    const retryAfterSecs = retryAfter ? parseInt(retryAfter, 10) : 60;
    return `Rate limited. Please wait ${retryAfterSecs}s before trying`;
  } else if (err.response?.status === 403 && err.response?.data?.upgradeRequired) {
    // Photo limit reached
    const tier = err.response?.data?.tier || 'your tier';
    const limit = err.response?.data?.limit || 0;
    return `Photo limit reached for ${tier} (${limit} photos max per item). Upgrade to PRO for 10 photos per item.`;
  } else if (err.response?.status === 413) {
    // Bug fix (2026-07-03): should be rare now that autoEnhanceImage caps resolution
    // before upload, but keep an honest message instead of the generic fallback if a
    // device still somehow produces an oversized file.
    return 'Photo too large. Try a lower-detail shot or check your camera settings.';
  } else if (err.response?.data?.message) {
    return err.response.data.message;
  } else if (!axios.isAxiosError(err) && err instanceof Error && err.message) {
    // Bug fix (2026-07-14): a plain client-thrown Error (not an HTTP/network
    // failure) was previously falling into the "no response" branch below and
    // getting relabeled "Network error: check your connection and try again",
    // even on a fully healthy connection. These errors already carry an accurate,
    // user-friendly message (e.g. "The item you were adding this photo to is no
    // longer available."): show that instead of a misleading network message.
    // Confirmed via Sentry FINDASALE-NEXTJS-Q, 2026-07-14 (real organizer test account).
    return err.message;
  } else if (!err.response) {
    // No response at all on a real AxiosError = genuine network-level failure
    // (offline, DNS, request aborted): distinct from a server error or a plain
    // client-side Error, worth telling the user which it was.
    return 'Network error. Check your connection and try again';
  }
  return 'Upload failed';
}

type ActiveTab = 'camera' | 'batch' | 'manual';

interface RapidItem {
  id: string;
  thumbnailUrl?: string;
  draftStatus: 'DRAFT' | 'PENDING_REVIEW' | 'PUBLISHED';
  title?: string;
  category?: string;
  aiError?: string;
  aiErrorLog?: unknown[];
  photoUrls?: string[];
  autoEnhanced?: boolean;
  ebayListingId?: string;
  // GET /items/drafts?saleId= returns this per item (failed, unseen marketplace pushes; 0 when none).
  marketplacePushFailedCount?: number;
  // Newest eBay push was blocked because the item needs more information (error code), else null. Not a failure.
  marketplacePushNeedsInfoCode?: string | null;
}

// Add Items collapsed-row multi-channel status (2026-09-14) -- see
// claude_docs/ux-spotchecks/add-items-collapsed-row-publish-status-2026-09-14.md
// and claude_docs/feature-notes/ADR-2026-09-14-add-items-multichannel-status-aggregation.md.
// item.channelStatus comes from getDraftItemsBySaleId's response (itemController.ts).
type ChannelDotState = 'PUBLISHED' | 'ELIGIBLE' | 'PUBLISHED_INELIGIBLE' | null | undefined;
// Per-marketplace pause (2026-09-30): the paused list uses server platform names; the dot config above is keyed
// by channelStatus keys. A paused channel is shown as unavailable ("Paused") and never as eligible/live.
const PAUSE_NAME_TO_DOT_KEY: Record<string, string> = {
  FACEBOOK: 'facebook', CRAIGSLIST: 'craigslist', GUMTREE_AU: 'gumtreeAu',
  POSHMARK: 'poshmark', MERCARI: 'mercari', VINTED: 'vinted', GRAILED: 'grailed',
};
const PAUSED_TOOLTIP = 'Paused in your extension settings. Items will not be listed here until you resume.';
const CHANNEL_DOT_CONFIG: Array<{ key: string; label: string; color: string; border: string; tint: string }> = [
  { key: 'ebay', label: 'eBay', color: 'bg-blue-500', border: 'border-blue-500', tint: 'bg-blue-500/25' },
  { key: 'shopify', label: 'Shopify', color: 'bg-emerald-500', border: 'border-emerald-500', tint: 'bg-emerald-500/25' },
  { key: 'facebook', label: 'Facebook Marketplace', color: 'bg-indigo-500', border: 'border-indigo-500', tint: 'bg-indigo-500/25' },
  { key: 'craigslist', label: 'Craigslist', color: 'bg-purple-500', border: 'border-purple-500', tint: 'bg-purple-500/25' },
  { key: 'gumtreeAu', label: 'Gumtree AU', color: 'bg-teal-500', border: 'border-teal-500', tint: 'bg-teal-500/25' },
  { key: 'grailed', label: 'Grailed', color: 'bg-neutral-500', border: 'border-neutral-500', tint: 'bg-neutral-500/25' },
  { key: 'poshmark', label: 'Poshmark', color: 'bg-pink-500', border: 'border-pink-500', tint: 'bg-pink-500/25' },
  { key: 'mercari', label: 'Mercari', color: 'bg-orange-500', border: 'border-orange-500', tint: 'bg-orange-500/25' },
  { key: 'vinted', label: 'Vinted', color: 'bg-teal-600', border: 'border-teal-600', tint: 'bg-teal-600/25' },
  { key: 'discogs', label: 'Discogs', color: 'bg-amber-600', border: 'border-amber-600', tint: 'bg-amber-600/25' },
  { key: 'reverb', label: 'Reverb', color: 'bg-orange-600', border: 'border-orange-600', tint: 'bg-orange-600/25' },
  { key: 'etsy', label: 'Etsy', color: 'bg-lime-600', border: 'border-lime-600', tint: 'bg-lime-600/25' },
];
/** Small per-connected-channel dot cluster for the collapsed Add Items row.
 * Filled dot = published. Outlined/tinted dot = eligible, not yet published.
 * A channel with no status (not eligible / organizer hasn't connected it) renders
 * nothing at all -- no permanently-empty dot. Every active channel gets its own
 * dot (no cap, no "+N" overflow badge -- Patrick 2026-09-15: show them all).
 * Wraps onto a second line via flex-wrap if an item has many active channels. */
function ChannelStatusDots({ channelStatus, pausedKeys }: { channelStatus?: Record<string, ChannelDotState> | null; pausedKeys?: string[] }) {
  if (!channelStatus) return null;
  const active = CHANNEL_DOT_CONFIG.filter(c => channelStatus[c.key] === 'PUBLISHED' || channelStatus[c.key] === 'ELIGIBLE' || channelStatus[c.key] === 'PUBLISHED_INELIGIBLE');
  if (active.length === 0) return null;
  const pausedActive = active.filter(c => pausedKeys?.includes(c.key));
  return (
    <div className="flex items-center flex-wrap gap-0.5 mt-0.5" aria-label="Marketplace publish status">
      {active.map(c => {
        const state = channelStatus[c.key];
        if (pausedKeys?.includes(c.key)) {
          return (
            <span key={c.key} title={`${c.label}: Paused. ${PAUSED_TOOLTIP}`} className="w-2.5 h-2.5 rounded-full border-2 border-dashed border-gray-400 bg-gray-200 dark:bg-gray-700" />
          );
        }
        // FIX 2026-09-28 (S-COMPLIANCE-STALE-PUBLISHED-DOT): a third dot state for an item that IS
        // still live on this platform but is now blocked by a policy rule added after it was
        // posted (e.g. the Facebook weapons/coin-currency rules) -- a plain green "Published" dot
        // wrongly implied these were normal, compliant listings. Rendered as a solid red ring so it
        // reads as "needs attention," distinct from both the filled brand-color dot (compliant and
        // live) and the outlined tinted dot (eligible, not yet published).
        if (state === 'PUBLISHED_INELIGIBLE') {
          const title = `${c.label}: Published, but no longer eligible on this marketplace -- needs removal`;
          return (
            <span key={c.key} title={title} className="relative w-2.5 h-2.5 rounded-full">
              <span className={`absolute inset-0 rounded-full ${c.color}`} />
              <span className="absolute -inset-0.5 rounded-full border-2 border-red-600" />
            </span>
          );
        }
        const title = `${c.label}: ${state === 'PUBLISHED' ? 'Live' : 'Eligible, not yet published'}`;
        return state === 'PUBLISHED' ? (
          <span key={c.key} title={title} className={`w-2 h-2 rounded-full ${c.color}`} />
        ) : (
          <span key={c.key} title={title} className={`w-2.5 h-2.5 rounded-full border-2 ${c.border} ${c.tint}`} />
        );
      })}
      {pausedActive.length > 0 && (
        <span className="ml-1 text-[10px] text-gray-500 dark:text-gray-400" title={PAUSED_TOOLTIP}>
          <span className="sm:hidden">Paused</span>
          <span className="hidden sm:inline">Paused: {pausedActive.map(c => c.label).join(', ')}</span>
        </span>
      )}
    </div>
  );
}

const CATEGORIES = [
  'Furniture',
  'Jewelry',
  'Art & Decor',
  'Clothing',
  'Kitchenware',
  'Tools & Hardware',
  'Collectibles',
  'Electronics',
  'Books & Media',
  'Other',
];

// Canonical conditions (NEW, USED, REFURBISHED, PARTS_OR_REPAIR) and their labels come from lib/conditionModel.ts.
// Used goods also get a grade A to D (the grade picker below). Legacy stored values (LIKE_NEW, GOOD, FAIR, POOR)
// display normalized in the row editor and are not re-saved unless the organizer changes them (lib/addItemsRow.ts).
const CONDITIONS: string[] = [...CANONICAL_CONDITIONS];
const CONDITION_LABELS: Record<string, string> = CANONICAL_CONDITION_LABELS;

const normalizeToArray = (value: string | undefined, arr: string[]): string => {
  if (!value) return '';
  const lowerValue = value.toLowerCase();
  const match = arr.find(item => item.toLowerCase() === lowerValue);
  return match || '';
};

const formatCategory = (category: string | null | undefined): string => {
  if (!category) return '';
  return decodeHtmlEntities(category);
};

// Saved-time line for the Add Items row preview (2026-10-04). Pure helper, evaluated at render time (refreshes on refetch).
// lastEditedAt is the organizer-edit stamp (Item.lastEditedAt); when it is null we fall back to "Added <date>" from createdAt.
// Returns null when neither value is usable, so nothing is rendered.
const formatSavedStamp = (
  lastEditedAt: string | null | undefined,
  createdAt: string | null | undefined
): { text: string; title: string } | null => {
  const parse = (v: string | null | undefined): Date | null => {
    if (!v) return null;
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  };
  const shortDate = (d: Date): string => {
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleDateString(undefined, sameYear
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' });
  };
  const edited = parse(lastEditedAt);
  if (edited) {
    const now = new Date();
    const mins = Math.floor((now.getTime() - edited.getTime()) / 60000);
    let text: string;
    if (mins < 1) {
      text = 'Saved just now';
    } else if (mins < 60) {
      text = `Saved ${mins} min ago`;
    } else if (mins < 60 * 24 && edited.toDateString() === now.toDateString()) {
      const hrs = Math.floor(mins / 60);
      text = `Saved ${hrs} ${hrs === 1 ? 'hour' : 'hours'} ago`;
    } else {
      const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      text = edited.toDateString() === yesterday.toDateString() ? 'Saved yesterday' : `Saved ${shortDate(edited)}`;
    }
    return { text, title: `Last saved ${edited.toLocaleString()}` };
  }
  const created = parse(createdAt);
  if (created) {
    return { text: `Added ${shortDate(created)}`, title: `Added ${created.toLocaleString()}` };
  }
  return null;
};

const computeDraftStatus = (item: any): 'DRAFT' | 'PENDING_REVIEW' | 'PUBLISHED' => {
  // Use draftStatus from database as source of truth
  // This field is now returned from GET /api/items?saleId=...
  if (item.draftStatus === 'DRAFT' || item.draftStatus === 'PENDING_REVIEW' || item.draftStatus === 'PUBLISHED') {
    return item.draftStatus;
  }
  // Fallback for items created locally before first save (e.g., temp-* IDs during rapidfire)
  return 'DRAFT';
};

// Quick-edit row: units / cost basis / consignor / markdown opt-out. Each value is stored together with
// the value it was LOADED with (the *Initial twin) so Save can send only what the organizer changed,
// and never writes a default or stale value back over the real one.
const buildRowCommerceState = (item: any) => {
  // The quick-edit "In stock" field is the one stock number; Save sends it as `inStock` and the server does the rest.
  const inStock = String(inStockFromItem(item));
  const costBasis = item.costBasis != null && item.costBasis !== '' ? String(item.costBasis) : '';
  const consignorId: string = item.consignorId || item.consignor?.id || '';
  const excludeFromMarkdown = item.excludeFromMarkdown === true;
  return {
    inStock,
    inStockInitial: inStock,
    costBasis,
    costBasisInitial: costBasis,
    consignorId,
    consignorIdInitial: consignorId,
    excludeFromMarkdown,
    excludeFromMarkdownInitial: excludeFromMarkdown,
  };
};

const emptyForm = {
  title: '',
  description: '',
  category: '',
  condition: '',
  conditionGrade: '',
  price: '',
  listingType: 'FIXED',
  startingBid: '',
  reservePrice: '',
  auctionEndTime: '',
  reverseDailyDrop: '',
  reverseFloorPrice: '',
  shippingAvailable: false,
  shippingPrice: '',
  lotNumber: '',
  tags: [] as string[], // Feature #42: Voice-to-tag support
  photoUrls: [] as string[],
  consignorId: '' as string,
};

const AddItemsDetailPage = () => {
  const router = useRouter();
  const { saleId } = router.query;
  const { user, isLoading: authLoading } = useAuth();
  const { tier: orgTier, canAccess, tierKnown, isLapsed } = useOrganizerTier();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const { showSurvey } = useFeedbackSurvey();
  const inMutationFlight = useRef<boolean>(false);

  // Feature #42: Voice-to-tag input
  // `transcript` intentionally NOT destructured: handleVoiceExtract receives the final
  // transcript directly from stopListening's return to avoid the S724 closure race.
  const { isSupported: voiceSupported, isListening, startListening, stopListening } = useVoiceInput();
  const [voiceLoading, setVoiceLoading] = useState(false);

  const [activeTab, setActiveTab] = useState<ActiveTab>('camera');
  const [formData, setFormData] = useState(emptyForm);
  // First-time walkthrough
  const [showWalkthrough, setShowWalkthrough] = useState(false);
  const [csvModalOpen, setCsvModalOpen] = useState(false);
  const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set());
  // Client-side search/filter for the saved-items list (helps when a sale has 100+ items)
  const [itemSearch, setItemSearch] = useState('');
  // Sold-items filter (Patrick feedback 2026-08-02): segmented control, not a separate
  // input-method tab: composes with itemSearch rather than replacing it.
  // Default 'active' (2026-08-13, Patrick confirmed): hide sold items by default so they
  // don't clutter the add-items list; organizer can still switch to All or Sold via the tabs.
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'sold' | 'returned'>('active');
  // Crosslist-blocker filter (2026-10-21): click a summary chip to show only items missing weight/dimensions or marked not for shipping.
  const [crosslistFilter, setCrosslistFilter] = useState<CrosslistFilter | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [reopenTarget, setReopenTarget] = useState<{ id: string; title: string; lastSoldVia: string | null } | null>(null); // reopen-sale dialog
  const [deleteConfirmTitle, setDeleteConfirmTitle] = useState<string>('');
  const [bulkPrice, setBulkPrice] = useState('');
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraAnalyzing, setCameraAnalyzing] = useState(false);
  const [regularAnalyzing, setRegularAnalyzing] = useState(false);
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(false);
  const [photoUploading, setPhotoUploading] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [bulkDeleteCount, setBulkDeleteCount] = useState(0);

  // Rapidfire Mode state
  const [captureMode, setCaptureMode] = useState<'rapidfire' | 'regular'>('rapidfire');
  const [rapidItems, setRapidItems] = useState<RapidItem[]>([]);

  // Consignor-scoped rapid capture (2026-09-25): when set, every item created via the
  // camera flow (both rapidfire and regular-mode create paths -- both route through
  // POST /upload/rapidfire, see processAndUploadRapidPhoto below) is attributed to this
  // consignor automatically. Persisted to sessionStorage per-sale (never localStorage) so
  // it survives navigating away and back within the same tab, but never silently outlives
  // the tab or leaks across sales. Ends only via an explicit organizer action -- the page
  // banner's or the in-camera banner's "End session" button -- never implicitly.
  const [scopedConsignor, setScopedConsignor] = useState<{ id: string; name: string } | null>(null);
  // Read at upload time (not capture time) to avoid a stale closure in the async capture
  // pipeline -- same pattern as addingToItemIdRef below.
  const scopedConsignorRef = useRef<{ id: string; name: string } | null>(null);

  const startConsignorSession = (id: string, name: string) => {
    const target = { id, name };
    setScopedConsignor(target);
    scopedConsignorRef.current = target;
    try {
      sessionStorage.setItem(`findasale.rapidCaptureConsignor.${saleId}`, JSON.stringify(target));
    } catch {
      // best-effort persistence only -- session still works for this page load either way
    }
  };

  const endConsignorSession = () => {
    setScopedConsignor(null);
    scopedConsignorRef.current = null;
    try {
      sessionStorage.removeItem(`findasale.rapidCaptureConsignor.${saleId}`);
    } catch {
      // best-effort
    }
    showToast('Consignor capture session ended', 'info');
  };
  const [previewItemId, setPreviewItemId] = useState<string | null>(null);
  // Re-analyze from the PreviewModal error banner (mirrors review.tsx's
  // reanalyzingIds/reanalyzeErrors pattern): tracks in-flight items and the
  // last error per item so the modal can show a live "Re-analyzing…" state
  // and surface a real failure message instead of the previous silent no-op.
  const [reanalyzingIds, setReanalyzingIds] = useState<Set<string>>(new Set());
  const [reanalyzeErrors, setReanalyzeErrors] = useState<Map<string, string>>(new Map());
  const [aiPaused, setAiPaused] = useState(false);
  const [addingToItemId, setAddingToItemId] = useState<string | null>(null);
  // Ref to track current append target: avoids stale closure in async processAndUploadRapidPhoto
  // This ref is read at upload time, not capture time, so it always has the latest value
  const addingToItemIdRef = useRef<string | null>(null);
  // Bug fix (2026-07-03): rapidfire's "+" (append to item) races against that same
  // item's own creation. Tapping + on an item whose real DB id hasn't arrived yet (still
  // showing its temp- placeholder) captures a photo whose append target is baked in as
  // that STALE temp- string; by the time the append request fires, "temp-..." was never
  // a real item, so POST /items/temp-xxx/photos 404s ("Item not found or access denied").
  // Confirmed via Sentry on a live production event: appendToItemId was literally
  // "temp-1783114597417-nv35i". The existing "update the ref to the real ID" logic below
  // only fixes FUTURE captures -- it can't retroactively fix a call already in flight
  // with the stale id as a parameter. Fix: track a resolvable promise per temp id created
  // for a new item; any append call targeting a temp- id awaits that specific item's
  // real id before firing, instead of racing it.
  const tempItemResolvers = useRef<Record<string, { promise: Promise<string>; resolve: (id: string) => void; reject: (err: Error) => void }>>({});
  // Bug fix (2026-07-14): resolved values are kept here (not deleted) so a
  // still-in-flight append call that reaches resolveAppendTargetId AFTER the item's
  // own creation already resolved doesn't find a missing entry and wrongly throw
  // "item no longer available". Root cause: the per-photo pipeline (auto-enhance ->
  // crop -> quality check) can take several seconds, during which a
  // sibling photo's item-creation call can finish and delete the pending-promise
  // entry first. Confirmed via Sentry FINDASALE-NEXTJS-Q, 2026-07-14.
  const resolvedTempIds = useRef<Record<string, string>>({});
  // Temp ids the organizer deleted before their upload finished (see handleDeleteDraft).
  const discardedTempIds = useRef<Set<string>>(new Set());
  // Saved items deleted on this page, so photos still on their way to one are not reported as failed.
  const discardedItemIds = useRef<Set<string>>(new Set());
  // Captures waiting for the answer to the lighting question, by temp id. The queue on screen follows this one.
  const heldCaptures = useRef(new Map<string, QualityReviewEntry<Blob>>());
  // New items whose only photo was left out for being dark. A photo that was meant to join one starts the item instead.
  const leftOutItems = useRef(new Set<string>());
  // Temp ids that stand for another item: a photo being added to one, or a left out item that another photo started.
  const sameItemAs = useRef(new Map<string, string>());
  const itemBehind = (id: string): string => {
    const other = sameItemAs.current.get(id);
    return other ? itemBehind(other) : id;
  };
  // Photos whose upload failed, by their entry in the strip. They stay here for "Try again". `target` is the item they
  // belong to, or null when they still have to become one.
  const keptPhotos = useRef(new Map<string, { photos: CameraPhoto<Blob>[]; target: string | null }>());
  // The page is gone, though uploads still finish. Nobody can tap "Try again" any more.
  const hasLeft = useRef(false);

  const registerTempItem = (tempId: string) => {
    let resolveFn!: (id: string) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<string>((resolve, reject) => { resolveFn = resolve; rejectFn = reject; });
    // Swallow unhandled-rejection console warnings for the common case where nothing
    // ever calls resolveAppendTargetId for this tempId -- Promise.race() there still
    // observes the same underlying promise's rejection correctly; this parallel .catch
    // just exists so an unconsumed rejection doesn't log a spurious browser warning.
    promise.catch(() => {});
    tempItemResolvers.current[tempId] = { promise, resolve: resolveFn, reject: rejectFn };
  };

  const resolveTempItem = (tempId: string, realId: string) => {
    resolvedTempIds.current[tempId] = realId;
    // An open preview follows the item to its real id.
    setPreviewItemId((prev) => (prev === tempId ? realId : prev));
    tempItemResolvers.current[tempId]?.resolve(realId);
    delete tempItemResolvers.current[tempId];
  };

  // Bug fix (2026-08-11): counterpart to resolveTempItem for the failure path.
  // Sentry FINDASALE-NEXTJS-V ("Timed out waiting for the item to finish creating.")
  // fired 31s after a 502 on the item-creation call (FINDASALE-NEXTJS-T) because the
  // creation call's catch block never resolved OR rejected this tempId's pending
  // promise -- any append call already waiting on it via resolveAppendTargetId just
  // sat idle until the hardcoded 20s race timeout fired, surfacing a vague generic
  // message instead of the real, immediate reason. Rejecting here unblocks that wait
  // right away with a specific, actionable message.
  const rejectTempItem = (tempId: string, message: string) => {
    tempItemResolvers.current[tempId]?.reject(new Error(message));
    delete tempItemResolvers.current[tempId];
  };

  // Resolves a possibly-still-temporary append target to its real item id before use.
  // Waits up to 20s for the underlying item's own creation to finish (not counting the time its lighting question
  // is open); if there's nothing to wait on (already failed/removed) or it never resolves in time, throws instead of
  // attempting a request that would just 404. Null means: the item was never made, so this capture starts it.
  const resolveAppendTargetId = async (appendToItemId: string, tempId: string): Promise<string | null> => {
    const target = itemBehind(appendToItemId);
    if (!target.startsWith('temp-')) return target;
    // Check the resolved-value cache first (see resolvedTempIds doc above): the
    // target item may have already finished creating even though this specific
    // append call is only now reaching this point.
    const alreadyResolved = resolvedTempIds.current[target];
    if (alreadyResolved) return alreadyResolved;
    const pending = tempItemResolvers.current[target];
    if (pending) {
      try {
        return await waitUnlessHeld(pending.promise, () => heldCaptures.current.has(target), {
          limitMs: 20000,
          message: 'Timed out waiting for the item to finish creating.',
        });
      } catch (err) {
        if (!leftOutItems.current.has(target)) throw err;
        return resolveAppendTargetId(target, tempId); // another photo may have started it already
      }
    }
    if (leftOutItems.current.has(target)) {
      if (!discardedTempIds.current.has(tempId)) {
        sameItemAs.current.delete(tempId);
        sameItemAs.current.set(target, tempId);
        registerTempItem(tempId);
      }
      return null;
    }
    throw new Error(
      keptPhotos.current.has(target)
        ? "The first photo of this item isn't uploaded yet"
        : 'The item you were adding this photo to is no longer available.'
    );
  };
  const { queue, enqueue, uploadingCount } = useUploadQueue(saleId as string);

  // "There may be a person in this photo": one check for the camera, one for photos picked in the form.
  const cameraPersonCheck = usePersonCheck();
  const pickedPersonCheck = usePersonCheck();
  // Where each camera photo ended up, so Retake can take back exactly that photo.
  const cameraPhotos = useRef(new PhotoLedger());
  // Picked photos that may be asked about, with their URL once uploaded (null until then).
  const pickedPhotos = useRef(new Map<string, string | null>());
  const pickCounter = useRef(0);
  const forgetPicked = pickedPersonCheck.forget;
  useEffect(() => {
    // The form was saved, cleared, or the photo was removed by hand: nothing left to ask about.
    pickedPhotos.current.forEach((url, key) => {
      if (!url || formData.photoUrls.includes(url)) return;
      pickedPhotos.current.delete(key);
      forgetPicked(key);
    });
  }, [formData.photoUrls, forgetPicked]);

  // Phase 3.5: Tiered lighting quality system state
  // 2026-11-04: one queue entry per capture (keyed by its temp id) instead of one shared set of
  // pending fields, so a later capture can never overwrite an earlier capture's pending photo.
  // The overlay shows the oldest entry; see lib/qualityReviewQueue.ts.
  const [qualityQueue, setQualityQueue] = useState<QualityReviewEntry<Blob>[]>([]);
  const currentQuality = currentQualityReview(qualityQueue);
  // Closing the camera with the question still open keeps the photos: no answer means "use it".
  const cameraOpenRef = useRef(false);
  useEffect(() => {
    cameraOpenRef.current = cameraOpen;
    if (!cameraOpen) qualityQueue.forEach((entry) => answerLighting(entry, 'use'));
    return () => {
      cameraOpenRef.current = false;
    };
  }, [cameraOpen, qualityQueue]);
  // Leaving the page (it is mounted anew for every address) is closing the camera too, and the last chance for photos
  // that failed. Uploads carry on after the page is gone. (Set further down, where the functions it calls exist.)
  const finishUploads = useRef(() => {});
  useEffect(() => {
    hasLeft.current = false;
    return () => {
      hasLeft.current = true;
      finishUploads.current();
    };
  }, []);
  // Held, uploading and failed photos are all still in the ledger.
  useLeaveWarning(() => cameraPhotos.current.busy());

  // Bundle delete confirmation state: replaces native confirm() at row level
  const [confirmingBundleId, setConfirmingBundleId] = useState<string | null>(null);

  // Bounty match modal state
  const [bountyMatchOpen, setBountyMatchOpen] = useState(false);
  const [bountyMatches, setBountyMatches] = useState<any[]>([]);
  // #403: Bundle wizard state
  const [bundlePanelOpen, setBundlePanelOpen] = useState(false);
  const [bundleTitle, setBundleTitle] = useState('');
  const [bundlePrice, setBundlePrice] = useState('');
  const [bundleDescription, setBundleDescription] = useState('');
  const [bundleItemIds, setBundleItemIds] = useState<Set<string>>(new Set());
  const [bundleSaving, setBundleSaving] = useState(false);
  const [editingBundleId, setEditingBundleId] = useState<string | null>(null);
  const [matchingItemId, setMatchingItemId] = useState<string | null>(null);
  const [matchingItemTitle, setMatchingItemTitle] = useState<string>('');

  // Phase 3-5: Bulk Operations Toolkit state
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [bulkConfirmData, setBulkConfirmData] = useState<{
    operation: string;
    value?: any;
  } | null>(null);
  const [bulkPhotoModalOpen, setBulkPhotoModalOpen] = useState(false);

  // Expandable item cards (like review & publish page)
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [itemEditState, setItemEditState] = useState<Record<string, { title: string; price: string; category: string; condition: string; conditionGrade: string; conditionInitial: string; conditionGradeInitial: string; description: string; lotNumber: string; inStock: string; inStockInitial: string; costBasis: string; costBasisInitial: string; consignorId: string; consignorIdInitial: string; excludeFromMarkdown: boolean; excludeFromMarkdownInitial: boolean; ebayCategoryId: string; ebayCategoryName: string; packageWeightOz: string; packageLengthIn: string; packageWidthIn: string; packageHeightIn: string }>>({});
  // Tracks which items had their Weight (oz) field directly edited in this card's inline
  // eBay & Shipping panel, so handleInlineItemSave knows to send packageConfirmedByOrganizer.
  // Mirrors review.tsx's weightTouched pattern exactly (scoped per-item id, only the weight
  // box drives eBay's publish-block guard, not the other package dimension fields).
  const [inlineWeightTouched, setInlineWeightTouched] = useState<Set<string>>(new Set());
  const [sortBy, setSortBy] = useState<'name' | 'price' | 'status' | 'date'>('date');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  // Collapsed-by-default "eBay & Shipping" sub-section per item in the expanded quick-edit card
  const [itemEbaySectionOpen, setItemEbaySectionOpen] = useState<Record<string, boolean>>({});

  const getItemEditState = useCallback((item: any) => {
    return itemEditState[item.id] || {
      title: item.title || '',
      price: item.price != null ? item.price.toString() : '',
      category: item.category || '',
      ...buildRowConditionState(item),
      description: item.description || '',
      lotNumber: item.lotNumber || '',
      ...buildRowCommerceState(item),
      ebayCategoryId: item.ebayCategoryId || '',
      ebayCategoryName: item.ebayCategoryName || '',
      packageWeightOz: item.packageWeightOz != null ? item.packageWeightOz.toString() : '',
      packageLengthIn: item.packageLengthIn != null ? item.packageLengthIn.toString() : '',
      packageWidthIn: item.packageWidthIn != null ? item.packageWidthIn.toString() : '',
      packageHeightIn: item.packageHeightIn != null ? item.packageHeightIn.toString() : '',
    };
  }, [itemEditState]);

  // Saves the quick-edit card. Resolves true when the PUT succeeded (or there was nothing to save).
  // inStock / costBasis / consignorId / excludeFromMarkdown are sent ONLY when the organizer changed
  // them from the loaded value, so an unknown or stale value is never written over the real one.
  const saveInlineItem = useCallback(async (itemId: string): Promise<boolean> => {
    const state = itemEditState[itemId];
    if (!state) return true;
    const changed: Record<string, any> = {};
    if (state.inStock !== state.inStockInitial) {
      // The one In stock number (integer, 0 allowed). The server works out the rest.
      changed.inStock = parseInStockText(state.inStock);
    }
    if (state.costBasis !== state.costBasisInitial) {
      const trimmedCost = state.costBasis.trim();
      if (trimmedCost === '') {
        changed.costBasis = null;
      } else {
        const parsedCost = parseFloat(trimmedCost);
        if (isNaN(parsedCost) || parsedCost < 0) {
          showToast('Cost basis must be a number, 0 or higher', 'error');
          return false;
        }
        changed.costBasis = parsedCost;
      }
    }
    if (state.consignorId !== state.consignorIdInitial) {
      changed.consignorId = state.consignorId || null;
    }
    if (state.excludeFromMarkdown !== state.excludeFromMarkdownInitial) {
      changed.excludeFromMarkdown = state.excludeFromMarkdown;
    }
    try {
      const saveRes = await api.put(`/items/${itemId}`, {
        title: state.title,
        price: state.price ? parseFloat(state.price) : undefined,
        category: state.category,
        // Only condition / grade the organizer actually changed (a legacy value shown normalized is never re-saved).
        ...buildConditionPutFields(state),
        description: state.description,
        lotNumber: state.lotNumber || null,
        ...changed,
        ebayCategoryId: state.ebayCategoryId || null,
        ebayCategoryName: state.ebayCategoryName || null,
        packageWeightOz: state.packageWeightOz ? parseInt(state.packageWeightOz, 10) : undefined,
        packageLengthIn: state.packageLengthIn ? parseFloat(state.packageLengthIn) : undefined,
        packageWidthIn: state.packageWidthIn ? parseFloat(state.packageWidthIn) : undefined,
        packageHeightIn: state.packageHeightIn ? parseFloat(state.packageHeightIn) : undefined,
        // Organizer typed a real weight in this card's inline Weight (oz) field: record it
        // as confirmed so eBay publish stops treating it as an AI estimate. Never sent when
        // the field was left untouched (see inlineWeightTouched above; mirrors review.tsx).
        ...(inlineWeightTouched.has(itemId) && state.packageWeightOz
          ? { packageConfirmedByOrganizer: true, packageEstimateSource: 'ORGANIZER' }
          : {}),
      });
      // What is on screen is now what is saved: reset the "loaded value" baselines so a second Save
      // (or Publish) from this same open card does not resend values that already went through.
      setItemEditState((prev) => {
        const cur = prev[itemId];
        if (!cur) return prev;
        return { ...prev, [itemId]: {
          ...cur,
          inStockInitial: cur.inStock,
          costBasisInitial: cur.costBasis,
          consignorIdInitial: cur.consignorId,
          excludeFromMarkdownInitial: cur.excludeFromMarkdown,
          // 2026-10-29: the server can change the price itself (ticking "Keep out of automatic markdowns" on a
          // marked-down item restores its pre-markdown price). Show the saved price so a second Save does not send
          // the old marked-down price back as a manual edit.
          ...(typeof saveRes?.data?.price === 'number' ? { price: String(saveRes.data.price) } : {}),
        } };
      });
      queryClient.invalidateQueries({ queryKey: ['items', saleId] });
      return true;
    } catch (err: any) {
      showToast(err?.response?.data?.message || 'Failed to save item', 'error');
      return false;
    }
  }, [itemEditState, saleId, queryClient, showToast, inlineWeightTouched]);

  const handleInlineItemSave = useCallback(async (itemId: string) => {
    const ok = await saveInlineItem(itemId);
    if (!ok) return;
    showToast('Item saved', 'success');
    setExpandedItemId(null);
  }, [saveInlineItem, showToast]);

  // Sort items based on current sort state
  const getSortedItems = useCallback((itemsToSort: any[]) => {
    const sorted = [...itemsToSort];
    sorted.sort((a: any, b: any) => {
      let comparison = 0;

      if (sortBy === 'name') {
        comparison = (a.title || '').localeCompare(b.title || '');
      } else if (sortBy === 'price') {
        comparison = (a.price || 0) - (b.price || 0);
      } else if (sortBy === 'status') {
        const statusOrder = { 'DRAFT': 0, 'PENDING_REVIEW': 1, 'PUBLISHED': 2 };
        const statusA = statusOrder[computeDraftStatus(a) as keyof typeof statusOrder] ?? -1;
        const statusB = statusOrder[computeDraftStatus(b) as keyof typeof statusOrder] ?? -1;
        comparison = statusA - statusB;
      } else if (sortBy === 'date') {
        const dateA = new Date(a.createdAt || 0).getTime();
        const dateB = new Date(b.createdAt || 0).getTime();
        comparison = dateA - dateB; // Ascending base; sortOrder flip below applies desc-default = newest first
      }

      return sortOrder === 'asc' ? comparison : -comparison;
    });
    return sorted;
  }, [sortBy, sortOrder]);

  // Feature #244: eBay CSV export state
  const [ebayExportOpen, setEbayExportOpen] = useState(false);
  const [ebayPhotoMode, setEbayPhotoMode] = useState<'watermarked' | 'clean'>('watermarked');
  const [ebayExporting, setEbayExporting] = useState(false);
  // True once the server (or the known tier) says this account cannot use the eBay export;
  // the modal then shows the PRO upsell instead of the Download button.
  const [ebayTierBlocked, setEbayTierBlocked] = useState(false);
  // QuickBooks CSV export state
  const [quickbooksExportOpen, setQuickbooksExportOpen] = useState(false);
  const [quickbooksExporting, setQuickbooksExporting] = useState(false);
  // True once the server (or the known tier) says this account cannot use the QuickBooks export;
  // the modal then shows the PRO upsell instead of the Download button.
  const [quickbooksTierBlocked, setQuickbooksTierBlocked] = useState(false);
  const [bulkTagModalOpen, setBulkTagModalOpen] = useState(false);
  const [bulkCategoryModalOpen, setBulkCategoryModalOpen] = useState(false);
  const [bulkConsignorModalOpen, setBulkConsignorModalOpen] = useState(false);
  const [bulkStatusModalOpen, setBulkStatusModalOpen] = useState(false);
  const [bulkPriceModalOpen, setBulkPriceModalOpen] = useState(false);
  const [bulkErrorModalOpen, setBulkErrorModalOpen] = useState(false);
  const [bulkPublishConfirmOpen, setBulkPublishConfirmOpen] = useState(false);
  // Ids to publish, captured when the toolbar Publish is clicked (not recomputed at confirm time).
  const [bulkPublishIds, setBulkPublishIds] = useState<string[]>([]);
  // Item id whose row-level Publish (save, then publish) is in flight; blocks double clicks.
  const [publishingItemId, setPublishingItemId] = useState<string | null>(null);
  const [bulkErrorData, setBulkErrorData] = useState<{
    title: string;
    message: string;
    errors?: Array<{ itemId: string; reason: string }>;
    itemCount?: number;
  } | null>(null);

  // BYOR (2026-09-06): off-platform sales opt-in status, read once here and passed down
  // into BulkStatusModal so the "Sold -- outside FindA.Sale" option knows whether to show
  // the confirmation fields or the "turn it on in Settings" explanation.
  const { usage: offPlatformUsage } = useOffPlatformUsage();

  // CRITICAL: All hooks must be called unconditionally at top of component (before any early returns)
  // React hooks rule: call hooks in the same order on every render
  const {
    data: sale,
    isLoading: saleLoading,
    isError: saleError,
    isFetching: saleFetching,
    refetch: refetchSale,
  } = useQuery({
    queryKey: ['sale', saleId],
    queryFn: async () => {
      if (!saleId) return null;
      const response = await api.get(`/sales/${saleId}`);
      return response.data || null;
    },
    enabled: !!saleId,
  });

  // 2026-10-23 (first-sale QA): an item can only be "live" when its sale is PUBLISHED. On a
  // DRAFT sale, approved (PUBLISHED-status) items are shown as "Approved" and go live on publish.
  const saleIsLive = sale?.status === 'PUBLISHED';

  // Consignor picker for individual item intake (TEAMS-tier only) -- lets the organizer
  // attach this item to a consignor at creation time instead of a separate edit trip.
  const {
    data: consignorOptions,
    isLoading: consignorsLoading,
    isError: consignorsError,
    refetch: refetchConsignors,
  } = useQuery({
    queryKey: ['consignors-for-item-picker'],
    queryFn: async () => {
      const response = await api.get('/consignors');
      return response.data as Array<{ id: string; name: string }>;
    },
    enabled: orgTier === 'TEAMS',
    staleTime: 60 * 1000,
  });

  // Consignment minimum is a SUGGESTION only (Patrick, 2026-10-07): non-blocking amber hint
  // under the Consignor field. TEAMS-only fetch; never gates save/submit.
  const consignmentMinimumCents = useConsignmentMinimumCents(orgTier === 'TEAMS');
  const consignorPriceNum = parseFloat(formData.price);
  const belowConsignmentMinimum =
    !!formData.consignorId &&
    formData.price !== '' &&
    !isNaN(consignorPriceNum) &&
    Math.round(consignorPriceNum * 100) < consignmentMinimumCents;

  // Per-marketplace pause (2026-09-30): paused platforms are shown as unavailable on the channel dots.
  // PRO-gated endpoint, so a 403 (lower tier) or any failure simply means "nothing paused".
  const { data: pausedMarketplaces = [] } = useQuery<string[]>({
    queryKey: ['paused-marketplaces'],
    queryFn: async () => {
      try {
        const r = await api.get('/extension/paused-marketplaces');
        return Array.isArray(r.data?.paused) ? r.data.paused : [];
      } catch {
        return [];
      }
    },
    enabled: orgTier === 'PRO' || orgTier === 'TEAMS',
    staleTime: 60 * 1000,
  });
  const pausedDotKeys = useMemo(
    () => pausedMarketplaces.map((p) => PAUSE_NAME_TO_DOT_KEY[p]).filter(Boolean),
    [pausedMarketplaces]
  );

  const { data: items = [], isLoading: itemsLoading, isError: itemsError, refetch: refetchItems } = useQuery({
    queryKey: ['items', saleId],
    queryFn: async () => {
      if (!saleId) return [];
      // Use organizer-authenticated drafts endpoint: avoids Hunt Pass rarity
      // filter that hides RARE items owned by the organizer within 6h.
      const response = await api.get(`/items/drafts?saleId=${saleId}`);
      return response.data || [];
    },
    enabled: !!saleId && !inMutationFlight.current,
  });

  // "All details" slide-up sheet (shared item form). One item id at a time; null = closed. Never auto-opened.
  const [sheetItemId, setSheetItemId] = useState<string | null>(null);
  // Rows whose quick-edit state may now be older than what the sheet saved. Once the refreshed drafts list arrives, any
  // open quick editor for those rows is re-seeded from it, so a later quick "Save" cannot write the old values back.
  const staleEditIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const stale = staleEditIdsRef.current;
    if (stale.size === 0) return;
    const fresh = (items as any[]).filter((it: any) => it && stale.has(it.id));
    if (fresh.length === 0) return;
    setItemEditState((prev) => {
      const next = { ...prev };
      for (const item of fresh) {
        if (!next[item.id]) continue;
        next[item.id] = {
          title: item.title || '',
          price: item.price != null ? item.price.toString() : '',
          category: item.category || '',
          ...buildRowConditionState(item),
          description: item.description || '',
          lotNumber: item.lotNumber || '',
          ...buildRowCommerceState(item),
          ebayCategoryId: item.ebayCategoryId || '',
          ebayCategoryName: item.ebayCategoryName || '',
          packageWeightOz: item.packageWeightOz != null ? item.packageWeightOz.toString() : '',
          packageLengthIn: item.packageLengthIn != null ? item.packageLengthIn.toString() : '',
          packageWidthIn: item.packageWidthIn != null ? item.packageWidthIn.toString() : '',
          packageHeightIn: item.packageHeightIn != null ? item.packageHeightIn.toString() : '',
        };
      }
      return next;
    });
    setInlineWeightTouched((prev) => {
      if (!fresh.some((it: any) => prev.has(it.id))) return prev;
      const next = new Set(prev);
      fresh.forEach((it: any) => next.delete(it.id));
      return next;
    });
    fresh.forEach((it: any) => stale.delete(it.id));
  }, [items]);

  // Sheet saved or closed: refresh the drafts list (title, price, "Saved ...", failed-push badge) and mark the row stale.
  const refreshAfterSheet = useCallback((itemId: string) => {
    staleEditIdsRef.current.add(itemId);
    queryClient.invalidateQueries({ queryKey: ['items', saleId] });
  }, [queryClient, saleId]);

  // The items query is disabled while a mutation is in flight (enabled reads inMutationFlight.current), and React Query
  // skips disabled queries on invalidateQueries/refetchQueries, so an invalidate fired from onSuccess never refetched the
  // list (rows, 'N published/draft' header, Review & Publish count and filter tabs stayed stale until a hard reload).
  // Call this from onSettled: clear the flag first, then refetch through the observer (which ignores `enabled`) and refresh
  // the sale-level / dashboard caches that show item counts.
  const settleItemsRefresh = () => {
    inMutationFlight.current = false;
    void refetchItems();
    queryClient.invalidateQueries({ queryKey: ['sale', saleId] });
    queryClient.invalidateQueries({ queryKey: ['organizer-sales'] });
  };

  // Client-side filtered view of the saved-items list (search by name/category/tag,
  // composed with the All/Active/Sold status filter). When the query is empty and the
  // status filter is 'all', this is the identical array reference behavior as `items`.
  const filteredItems = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    let result = items as any[];
    if (statusFilter === 'sold') {
      result = result.filter(hasSales); // an item with stock left and copies sold is on both tabs
    } else if (statusFilter === 'returned') {
      result = result.filter(hasReturns);
    } else if (statusFilter === 'active') {
      result = result.filter((it: any) => it?.status !== 'SOLD');
    }
    if (crosslistFilter) {
      result = result.filter((it: any) => matchesCrosslistFilter(getCrosslistBlockers(it), crosslistFilter));
    }
    if (!q) return result;
    return result.filter((it: any) => {
      const title = (it?.title || '').toString().toLowerCase();
      const category = (it?.category || '').toString().toLowerCase();
      const tags = Array.isArray(it?.tags)
        ? it.tags.join(' ').toLowerCase()
        : (it?.tags || '').toString().toLowerCase();
      return title.includes(q) || category.includes(q) || tags.includes(q);
    });
  }, [items, itemSearch, statusFilter, crosslistFilter]);

  // Summary-strip counts (non-sold items only; sold items no longer need crosslisting).
  const crosslistCounts = useMemo(
    () => countCrosslistBlockers((items as any[]).filter((it: any) => it?.status !== 'SOLD')),
    [items]
  );

  // #403: Fetch existing bundles for this sale
  const { data: bundles = [], isLoading: bundlesLoading, refetch: refetchBundles } = useQuery({
    queryKey: ['bundles', saleId],
    queryFn: async () => {
      if (!saleId) return [];
      const res = await api.get(`/sales/${saleId}/bundles`);
      return res.data || [];
    },
    enabled: !!saleId,
  });

  // P1-A: Validate saleId on route ready
  useEffect(() => {
    if (router.isReady && !saleId) {
      router.replace('/organizer/dashboard');
    }
  }, [router.isReady, saleId, router]);

  // Auto-open camera when navigated from edit/review page with URL params
  useEffect(() => {
    if (!router.isReady) return;
    if (router.query.openCamera === '1') {
      const mode = router.query.captureMode === 'rapidfire' ? 'rapidfire' : 'regular';
      const appendId = router.query.appendToItemId as string | undefined;
      setCaptureMode(mode as 'rapidfire' | 'regular');
      setActiveTab('camera');
      if (appendId) {
        // Pre-load the target item into the thumbnail strip and set it as append target
        api.get(`/items/${appendId}`).then((res) => {
          const it = res.data;
          setRapidItems([{
            id: it.id,
            thumbnailUrl: it.photoUrls?.[0] || it.thumbnailUrl,
            draftStatus: it.draftStatus || 'PENDING_REVIEW',
            title: it.title,
            photoUrls: it.photoUrls || [],
          }]);
          setAddingToItemId(appendId);
          addingToItemIdRef.current = appendId;
        }).catch(() => {});
      }
      // Consignor-scoped capture session (2026-09-25): arriving from the "Rapid Capture"
      // action on /organizer/consignors carries the consignor through as query params.
      // Starts (or overwrites) the scoped session for THIS sale.
      const queryConsignorId = router.query.consignorId as string | undefined;
      const queryConsignorName = router.query.consignorName as string | undefined;
      if (queryConsignorId && queryConsignorName) {
        startConsignorSession(queryConsignorId, queryConsignorName);
      }
      setCameraOpen(true);
    }
  }, [router.isReady, router.query.openCamera, router.query.captureMode, router.query.appendToItemId, router.query.consignorId, router.query.consignorName]);

  // Restore a previously-started consignor-scoped session for this sale if the organizer
  // navigated away (e.g. to the review page) and back within the same tab, without the
  // query params above (those only fire on the initial arrival from /organizer/consignors).
  // Never restores across a different saleId -- the session key is per-sale.
  useEffect(() => {
    if (!router.isReady || !saleId) return;
    if (router.query.consignorId) return; // handled by the effect above instead
    try {
      const raw = sessionStorage.getItem(`findasale.rapidCaptureConsignor.${saleId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.id && parsed?.name) {
          setScopedConsignor(parsed);
          scopedConsignorRef.current = parsed;
        }
      }
    } catch {
      // sessionStorage blocked/unavailable -- scoped session just won't survive navigation
    }
  }, [router.isReady, saleId, router.query.consignorId]);

  // First-time walkthrough: show once per browser (not per-sale)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const seen = localStorage.getItem('addItemsWalkthroughSeen');
    if (!seen) {
      setShowWalkthrough(true);
    }
  }, []);

  const handleWalkthroughDismiss = () => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('addItemsWalkthroughSeen', '1');
    }
    setShowWalkthrough(false);
    // Auto-open the camera so the user's first action is a capture
    setCameraOpen(true);
  };

  // OG-2: Fire survey when 10th item is added
  const itemCountRef = useRef<number>(0);
  useEffect(() => {
    if (items.length === 10 && itemCountRef.current !== 10) {
      itemCountRef.current = 10;
      showSurvey('OG-2');
    }
    itemCountRef.current = items.length;
  }, [items.length, showSurvey]);

  // Validate saleId on mount and when router is ready
  useEffect(() => {
    if (!router.isReady) return;

    const saleIdParam = router.query.saleId;
    if (!saleIdParam || typeof saleIdParam !== 'string' || saleIdParam.trim() === '') {
      showToast('Sale not found', 'error');
      router.replace('/organizer/dashboard');
    }
  }, [router.isReady, router.query.saleId, router, showToast]);

  // Refetch items when returning from edit-item page (ensures sort order is fresh)
  useEffect(() => {
    const handleFocus = () => {
      queryClient.invalidateQueries({ queryKey: ['items', saleId] });
    };
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [saleId, queryClient]);

  // Client-side spin-timeout safety net (belt-and-suspenders): guarantees a Rapidfire
  // thumbnail never spins forever, even if a backend status update is missed or the AI
  // job never advances the item. If an item has been DRAFT (spinning, no aiError) longer
  // than SPIN_TIMEOUT_MS, surface a needs-attention state so the spinner stops and the
  // thumbnail becomes tappable for manual entry.
  const draftSpinSinceRef = useRef<Record<string, number>>({});
  useEffect(() => {
    const SPIN_TIMEOUT_MS = 75_000;
    const timer = setInterval(() => {
      const now = Date.now();
      setRapidItems((prev) => {
        const seen = draftSpinSinceRef.current;
        let changed = false;
        const next = prev.map((it) => {
          const spinning =
            it.draftStatus === 'DRAFT' && !it.aiError && !it.id.startsWith('temp-');
          if (!spinning) {
            if (seen[it.id]) delete seen[it.id];
            return it;
          }
          if (!seen[it.id]) {
            seen[it.id] = now;
            return it;
          }
          if (now - seen[it.id] > SPIN_TIMEOUT_MS) {
            changed = true;
            return { ...it, aiError: 'Auto-tagging timed out. Tap to fill in manually' };
          }
          return it;
        });
        return changed ? next : prev;
      });
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  // Polling for draft status updates
  useEffect(() => {
    const draftItems = rapidItems.filter(
      (i) => i.draftStatus === 'DRAFT' && !i.aiError && !i.id.startsWith('temp-')
    );
    if (draftItems.length === 0 || aiPaused) return;

    // Counted per item: one deleted item must not stop the updates for the others.
    const notFound: Record<string, number> = {};
    const MAX_RETRIES = 10;

    const interval = setInterval(async () => {
      for (const item of draftItems) {
        if ((notFound[item.id] ?? 0) >= MAX_RETRIES) continue;
        try {
          const res = await api.get(`/items/${item.id}/draft-status`);
          const data = res.data;
          // Map aiErrorLog → aiError so a failed item surfaces the error badge and stops
          // spinning even if it is still (or stuck) in DRAFT. The draft-status endpoint
          // returns aiErrorLog (array); the carousel UI checks the aiError string.
          const derivedAiError =
            Array.isArray(data.aiErrorLog) && data.aiErrorLog.length > 0
              ? 'Auto-tagging failed. Fill in manually'
              : undefined;
          if (data.draftStatus !== 'DRAFT' || derivedAiError) {
            setRapidItems((prev) =>
              prev.map((i) =>
                i.id !== item.id ? i :
                { ...i, ...data, aiError: derivedAiError ?? i.aiError, thumbnailUrl: i.thumbnailUrl || data.thumbnailUrl }
              )
            );
          }
        } catch (e) {
          // If 404, stop retrying after MAX_RETRIES (item may have been deleted)
          if ((e as any).response?.status === 404) notFound[item.id] = (notFound[item.id] ?? 0) + 1;
        }
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [rapidItems, aiPaused]);

  // HOOKS RULE: All mutations must be called unconditionally before any early returns
  const createMutation = useMutation({
    mutationFn: async () => {
      const photoUrls = formData.photoUrls;
      // Map form field names to API field names for auction items
      let submitData: any = { ...formData, saleId, photoUrls };
      // ADR-106 charm-pricing parity (2026-08-16): `shippingAvailable`/`shippingPrice`
      // exist on emptyForm above but this page renders NO control for either one -- they
      // were being POSTed on every manual create as `false` / `''`. That trips createItem's
      // "organizer explicitly set shipping" branch (itemController.ts, the
      // `shippingAvailable !== undefined || shippingPrice !== undefined` test), which stamps
      // shippingPriceConfirmedByOrganizer=true + shippingPriceSource='ORGANIZER' onto an item
      // whose shippingPrice is NULL. updateItem's ADR-106 auto-suggest branch then skips the
      // item forever (`priorShippingConfirmed` short-circuits shouldAttemptAutoSuggest), so it
      // never receives the charm-priced ($9.99, not $10.00) native-checkout suggestion an
      // otherwise-identical item gets. Same "only send these keys when the organizer actually
      // touched the shipping controls" contract edit-item/[id].tsx enforces via shippingTouched
      // -- this page has no shipping control to touch, so it must never send them.
      delete submitData.shippingAvailable;
      delete submitData.shippingPrice;
      // Grade is optional and applies to used goods only; never POST an empty or stale one.
      if (!submitData.conditionGrade || !showRowGradePicker(submitData.condition)) delete submitData.conditionGrade;
      if (submitData.listingType === 'AUCTION') {
        submitData = {
          ...submitData,
          auctionStartPrice: submitData.startingBid ? parseFloat(submitData.startingBid) : null,
          auctionReservePrice: submitData.reservePrice ? parseFloat(submitData.reservePrice) : null,
          // Bug fix (2026-08-08, P1 data corruption): datetime-local inputs return a
          // naive local-time string with no timezone info (e.g. "2026-08-09T14:30").
          // Sending that string as-is to the backend meant Node (running in UTC on
          // Railway) parsed it via `new Date(str)` AS IF it were already UTC -- so an
          // organizer in Eastern time who picked 2:30 PM local got the auction closed
          // at 2:30 PM UTC, ~4-5 hours early. Confirmed: two real test auctions closed
          // with zero bids before they could be tested. `new Date(datetimeLocalString)`
          // (string has both date AND time, no 'Z'/offset) is spec-defined to parse as
          // LOCAL time in the browser, so building a Date from it here and converting
          // with .toISOString() is the correct, timezone-safe conversion to send.
          auctionEndTime: submitData.auctionEndTime
            ? new Date(submitData.auctionEndTime).toISOString()
            : null,
        };
        const { startingBid, reservePrice, ...cleanPayload } = submitData;
        submitData = cleanPayload;
      }
      // Reverse auction: the form holds dollars, the API takes whole cents plus the flag that starts the daily drop.
      const reverseFields = reverseAuctionFields(formData.listingType, dollarsToCents(formData.reverseDailyDrop), dollarsToCents(formData.reverseFloorPrice));
      delete submitData.reverseDailyDrop;
      delete submitData.reverseFloorPrice;
      if (reverseFields) submitData = { ...submitData, ...reverseFields };
      return await api.post(
        `/items`,
        submitData,
        { headers: { 'Content-Type': 'application/json' } }
      );
    },
    onMutate: () => { inMutationFlight.current = true; },
    onSuccess: (response: any) => {
      showToast('Item created successfully', 'success');

      // GA4 #470: first_item_uploaded conversion event (fires when items.length was 0 before this upload)
      if (items.length === 0 && typeof window !== 'undefined' && window.gtag) {
        window.gtag('event', 'first_item_uploaded', { sale_id: saleId as string });
        window.gtag('event', 'first_item_published', { event_category: 'engagement', sale_id: saleId as string }); // GA4 #465 Tier 2
      }

      queryClient.invalidateQueries({ queryKey: ['items', saleId] });
      // Keep the chosen consignor between manual entries (a consigned lot is usually keyed in back to back).
      setFormData({ ...emptyForm, consignorId: formData.consignorId });
      setBulkPrice('');

      // Fire bounty matching
      const newItemId = response.data?.id;
      const newItemTitle = response.data?.title || 'Item';
      if (newItemId) {
        setMatchingItemId(newItemId);
        setMatchingItemTitle(newItemTitle);
        matchMutation.mutate(newItemId);
      }
    },
    onError: (error: any) => {
      let message =
        error.response?.data?.message || 'Failed to create item';

      // Feature #75: Handle tier limit exceeded with upgrade CTA
      if (error.response?.data?.code === 'TIER_LIMIT_EXCEEDED') {
        const limit = error.response?.data?.limit || 200;
        message = `Item limit reached (${limit} items max for your tier).`;
        showToast(message, 'error');
        // Could optionally navigate to pricing: router.push('/organizer/pricing');
      } else {
        showToast(message, 'error');
      }
    },
    onSettled: () => { settleItemsRefresh(); },
  });

  const deleteMutation = useMutation({
    mutationFn: async (itemId: string) => {
      return await api.delete(`/items/${itemId}`);
    },
    onMutate: () => { inMutationFlight.current = true; },
    onSuccess: (_response, itemId) => {
      removeFromCarousel([itemId]);
      showToast('Item deleted', 'success');
      queryClient.invalidateQueries({ queryKey: ['items', saleId] });
      setDeleteConfirmId(null);
    },
    onError: (error: any) => {
      const message =
        error.response?.data?.message || 'Failed to delete item';
      showToast(message, 'error');
    },
    onSettled: () => { settleItemsRefresh(); },
  });

  // Backend failure rows are { id, reason | error }; the error modal wants { itemId, reason }.
  // Show the item title instead of a raw id when we have it.
  const normalizeBulkFailures = (list: any[]): Array<{ itemId: string; reason: string }> =>
    (list || []).map((f: any) => {
      const id = f?.itemId ?? f?.id ?? '';
      const title = (items as any[]).find((it: any) => it?.id === id)?.title;
      return { itemId: title || id || 'Item', reason: f?.reason || f?.error || f?.message || 'Could not be updated' };
    });

  const bulkUpdateMutation = useMutation({
    mutationFn: async (payload: { itemIds: string[]; operation: string; value?: any; priceType?: string; keepSelection?: boolean; soldChannel?: string | null }) => {
      // keepSelection is a UI-only flag (row-level Publish keeps the toolbar selection); never sent to the API.
      const body = { itemIds: payload.itemIds, operation: payload.operation, value: payload.value, priceType: payload.priceType, ...(payload.soldChannel ? { soldChannel: payload.soldChannel } : {}) };
      return await api.post(`/items/bulk`, body);
    },
    onMutate: () => { inMutationFlight.current = true; },
    onSuccess: (response: any, variables: { itemIds: string[]; operation: string; value?: any; priceType?: string; keepSelection?: boolean; soldChannel?: string | null }) => {
      const succeeded = response?.data?.succeeded || [];
      const failed = response?.data?.failed || [];
      const skipped = response?.data?.skipped || []; // P1-B: Handle skipped items from backend
      const count = response?.data?.count || succeeded.length || selectedItems.size;
      const operation = variables?.operation || bulkConfirmData?.operation || 'update';
      const operationLabel = {
        delete: 'Deleted',
        isActive: 'Updated visibility for',
        price: 'Updated price for',
        category: 'Updated category for',
        status: 'Updated status for',
        draftStatus: variables?.value === 'PUBLISHED' ? 'Published' : 'Updated status for',
        tags: 'Updated tags for',
        consignor: 'Attached consignor to',
      }[operation] || 'Updated';

      // P1-B: Show warning toast if items were skipped
      if (skipped.length > 0) {
        const skipReasons = skipped.map((s: { reason?: string }) => s.reason).filter(Boolean);
        const skipMessage = skipReasons.length > 0 ? `. ${skipReasons[0]}` : '';
        showToast(`${skipped.length} item(s) skipped${skipMessage}`, 'warning');
      }

      // 2026-10-11: moving Published items to Draft / Pending Review ends their live eBay / Discogs / Reverb / Etsy listings.
      // Best-effort on the server: the status change always stands, and any channel that could not be ended comes back here.
      const withdrawalWarnings: Array<{ itemId: string; channel?: string; reason?: string }> = response?.data?.withdrawalWarnings || [];
      const withdrawnListingsCount: number = response?.data?.withdrawnListingsCount || 0;
      if (withdrawalWarnings.length > 0) {
        const channels = Array.from(new Set(withdrawalWarnings.map((w) => w.channel).filter(Boolean))).join(', ');
        showToast(`Some live listings could not be ended automatically${channels ? ` (${channels})` : ''}. Check those listings and end them manually.`, 'warning');
      } else if (withdrawnListingsCount > 0) {
        showToast(`Ended ${withdrawnListingsCount} live marketplace listing${withdrawnListingsCount !== 1 ? 's' : ''}`, 'info');
      }
      // Extension-driven channels (Facebook, Craigslist, Vinted, ...) come down when the browser extension next runs.
      const extensionRemovalsQueued: number = response?.data?.extensionRemovalsQueued || 0;
      if (extensionRemovalsQueued > 0) {
        showToast(`${extensionRemovalsQueued} listing${extensionRemovalsQueued !== 1 ? 's' : ''} on extension-driven marketplaces will be removed the next time your browser extension runs. Keep Chrome open with the extension signed in.`, 'info');
      }

      // Check for partial failures (207 response with failed items)
      if (failed.length > 0) {
        const toastMessage = `${succeeded.length}/${count + failed.length} items updated. ${failed.length} skipped`;
        showToast(toastMessage, 'warning');

        setBulkErrorData({
          title: 'Partial Success',
          message: `${succeeded.length} item(s) updated successfully, ${failed.length} could not be updated.`,
          errors: normalizeBulkFailures(failed),
          itemCount: failed.length,
        });
        setBulkErrorModalOpen(true);
      } else if (succeeded.length > 0) {
        // All requested items succeeded (no failures, though may have been skipped)
        showToast(`${operationLabel} ${succeeded.length} item${succeeded.length !== 1 ? 's' : ''}`, 'success');
      } else if (failed.length === 0 && skipped.length === 0) {
        // Never finish silently: the server answered OK but reported no per-item results.
        showToast(response?.data?.message || 'No items were changed', 'info');
      }

      if (operation === 'delete') {
        const failedIds = new Set(failed.map((f: any) => f?.itemId ?? f?.id));
        const skippedIds = new Set(skipped.map((s: any) => s?.itemId ?? s?.id));
        removeFromCarousel(
          succeeded.length > 0
            ? succeeded.map((s: any) => (typeof s === 'string' ? s : s?.itemId ?? s?.id))
            : variables.itemIds.filter((id) => !failedIds.has(id) && !skippedIds.has(id))
        );
      }

      queryClient.invalidateQueries({ queryKey: ['items', saleId] });
      if (!variables?.keepSelection) setSelectedItems(new Set());
      setBulkPrice('');
      setBulkConfirmOpen(false);
      setBulkConfirmData(null);

      // Show error modal if there were per-item errors (backward compat)
      if (response.data.errors && response.data.errors.length > 0) {
        setBulkErrorData({
          title: 'Some items skipped',
          message: `${response.data.errors.length} item(s) could not be updated due to status restrictions`,
          errors: response.data.errors,
          itemCount: response.data.errors.length,
        });
        setBulkErrorModalOpen(true);
      }
    },
    onError: (error: any) => {
      const message =
        error?.response?.data?.message || error?.message || 'Failed to update items';
      showToast(message, 'error');

      // Bug fix S1163: backend names this field "failed", not "errors": this check
      // never matched, so the all-items-rejected case (e.g. "already sold") only ever
      // showed the generic toast above and never opened the detail modal with the
      // real per-item reason.
      const detailErrors = error.response?.data?.failed || error.response?.data?.errors;
      if (detailErrors && detailErrors.length > 0) {
        setBulkErrorData({
          title: 'Operation Failed',
          message,
          errors: normalizeBulkFailures(detailErrors),
          itemCount: detailErrors.length,
        });
        setBulkErrorModalOpen(true);
      }
    },
    onSettled: () => { settleItemsRefresh(); },
  });

  // Bounty matching mutation (fires after item creation)
  const matchMutation = useMutation({
    mutationFn: async (itemId: string) => {
      return await api.post('/bounties/match', { itemId });
    },
    onSuccess: (response: any) => {
      const matches = response.data.matches || [];
      if (matches.length > 0) {
        setBountyMatches(matches);
        setBountyMatchOpen(true);
      }
    },
    onError: (error: any) => {
      // Silently fail: matching is a bonus feature
      if (process.env.NODE_ENV !== 'production') console.error('Bounty matching error:', error);
      showToast("Couldn't check for bounty matches on this item", 'warning');
    },
  });

  // Auth guard: redirect from an effect, never during render
  const isBlocked = !authLoading && (!user || !user.roles?.includes('ORGANIZER'));
  useEffect(() => {
    if (isBlocked) router.push('/login');
  }, [isBlocked, router]);

  // Early returns after all hooks and mutations
  if (isBlocked) {
    return null;
  }

  // P1-A: Loading guard: don't render if saleId is falsy
  if (!saleId) {
    return null;
  }

  const publishedCount = items.filter((i: any) => computeDraftStatus(i) === 'PUBLISHED').length;
  const unpublishedCount = items.filter((i: any) => computeDraftStatus(i) !== 'PUBLISHED').length;
  const draftCount = items.filter((i: any) => computeDraftStatus(i) === 'DRAFT').length;
  const selectedItemsList = items.filter((i: any) => selectedItems.has(i.id));
  const selectedPublishable = selectedItemsList.filter((i: any) => computeDraftStatus(i) !== 'PUBLISHED');
  // Sold vs Active counts for the status filter pill row (Patrick feedback 2026-08-02)
  const soldItemCount = items.filter(hasSales).length;
  const returnedItemCount = items.filter(hasReturns).length;
  const activeItemCount = items.filter((i: any) => i.status !== 'SOLD').length;

  const handlePhotoUpload = (urls: string[]) => {
    setFormData((prev) => ({
      ...prev,
      photoUrls: [...prev.photoUrls, ...urls],
    }));
  };

  const handleRemovePhoto = (index: number) => {
    setFormData((prev) => ({
      ...prev,
      photoUrls: prev.photoUrls.filter((_, i) => i !== index),
    }));
  };

  // "Choose another" on a picked photo that may show a person. The key goes first, so a photo that is
  // still uploading is left out when its URL arrives.
  const handlePickedRetake = (key: string) => {
    const url = pickedPhotos.current.get(key);
    pickedPhotos.current.delete(key);
    pickedPersonCheck.retake(key);
    if (url) setFormData((prev) => ({ ...prev, photoUrls: prev.photoUrls.filter((u) => u !== url) }));
    photoInputRef.current?.click();
  };

  // Phase 3-5: Bulk operations handlers
  const handleBulkOperation = (operation: string, value?: any) => {
    if (operation === 'delete') {
      setBulkDeleteCount(selectedItems.size);
      setBulkConfirmData({ operation, value });
      setBulkDeleteConfirm(true);
    } else {
      setBulkConfirmData({ operation, value });
      setBulkConfirmOpen(true);
    }
  };

  const handleApplyBulkOperation = async () => {
    if (!bulkConfirmData) return;
    bulkUpdateMutation.mutate({
      itemIds: Array.from(selectedItems),
      operation: bulkConfirmData.operation,
      value: bulkConfirmData.value,
    });
  };

  const handleBulkPhotos = async (operation: 'add' | 'remove', photoUrls: string[]) => {
    try {
      const response = await api.post('/items/bulk/photos', {
        itemIds: Array.from(selectedItems),
        operation,
        photoUrls,
      });
      showToast(
        `${operation === 'add' ? 'Added' : 'Removed'} photos for ${response.data.count} item${response.data.count !== 1 ? 's' : ''}`,
        'success'
      );
      queryClient.invalidateQueries({ queryKey: ['items', saleId] });
      setSelectedItems(new Set());
    } catch (error: any) {
      const message = error.response?.data?.message || 'Failed to update photos';
      showToast(message, 'error');
    }
  };

  const handleBulkTags = async (operation: 'add' | 'remove', tags: string[]) => {
    bulkUpdateMutation.mutate({
      itemIds: Array.from(selectedItems),
      operation: 'tags',
      value: { tags, action: operation },
    });
  };

  const handleBulkCategory = async (category: string) => {
    bulkUpdateMutation.mutate({
      itemIds: Array.from(selectedItems),
      operation: 'category',
      value: category,
    });
  };

  const handleBulkConsignor = async (consignorId: string) => {
    bulkUpdateMutation.mutate({
      itemIds: Array.from(selectedItems),
      operation: 'consignor',
      value: { consignorId },
    });
  };

  const handleBulkStatus = async (status: string, soldChannel?: string | null) => {
    // DRAFT / PENDING_REVIEW / PUBLISHED live on Item.draftStatus; AVAILABLE / SOLD / RESERVED on Item.status.
    // The backend 'status' op only accepts the latter three, so route the publish-state values to 'draftStatus'.
    const isDraftStatusValue = status === 'DRAFT' || status === 'PENDING_REVIEW' || status === 'PUBLISHED';
    bulkUpdateMutation.mutate({
      itemIds: Array.from(selectedItems),
      operation: isDraftStatusValue ? 'draftStatus' : 'status',
      value: status,
      soldChannel,
    });
  };

  // Toolbar Publish: confirm first (shows the count and how many are already live), then publish
  // every selected item that is not already PUBLISHED through the same bulk endpoint as the other ops.
  const handleBulkPublishClick = () => {
    if (selectedPublishable.length === 0) {
      showToast('The selected items are already published', 'info');
      return;
    }
    setBulkPublishIds(selectedPublishable.map((i: any) => i.id));
    setBulkPublishConfirmOpen(true);
  };

  const handleConfirmBulkPublish = () => {
    const ids = bulkPublishIds;
    setBulkPublishConfirmOpen(false);
    if (ids.length === 0) {
      showToast('Nothing to publish: the selected items are already published', 'info');
      return;
    }
    bulkUpdateMutation.mutate({ itemIds: ids, operation: 'draftStatus', value: 'PUBLISHED' });
  };

  // Row Publish: save pending edits first, then publish this one item. A failed save stops here
  // (saveInlineItem already told the organizer why); per-item publish failures use the bulk error modal.
  const handlePublishItem = async (item: any) => {
    if (publishingItemId || bulkUpdateMutation.isPending) return;
    setPublishingItemId(item.id);
    try {
      const saved = await saveInlineItem(item.id);
      if (!saved) return;
      const res: any = await bulkUpdateMutation.mutateAsync({
        itemIds: [item.id],
        operation: 'draftStatus',
        value: 'PUBLISHED',
        keepSelection: true,
      });
      if (!(res?.data?.failed?.length > 0)) setExpandedItemId(null);
    } catch {
      // bulkUpdateMutation.onError already surfaced the toast / error modal
    } finally {
      setPublishingItemId(null);
    }
  };

  // BYOR (2026-09-06): "Sold -- outside FindA.Sale" doesn't go through the generic bulk
  // status endpoint (it isn't a real Item.status value and needs ownership/opt-in/consent
  // checks the bulk endpoint doesn't do). It calls the dedicated single-item endpoint once
  // per selected item instead -- v1 is single-item by design (stockTotal<=1), so looping
  // here is the whole "bulk" story for this action.
  const handleApplyOffPlatform = async (fields: OffPlatformFields) => {
    const itemIds = Array.from(selectedItems);
    const payload: MarkSoldOffPlatformPayload = {};
    if (fields.reportedAmount) {
      const parsed = parseFloat(fields.reportedAmount);
      if (!Number.isNaN(parsed)) payload.reportedAmount = parsed;
    }
    if (fields.paymentMethodNote) payload.paymentMethodNote = fields.paymentMethodNote;
    if (fields.buyerNameNote) payload.buyerNameNote = fields.buyerNameNote;
    if (fields.buyerEmailNote) payload.buyerEmailNote = fields.buyerEmailNote;
    if (fields.soldChannel) payload.soldChannel = fields.soldChannel;

    inMutationFlight.current = true;
    const succeeded: string[] = [];
    const failed: Array<{ itemId: string; reason: string }> = [];

    for (const itemId of itemIds) {
      try {
        await markItemSoldOffPlatform(itemId, payload);
        succeeded.push(itemId);
      } catch (err: any) {
        failed.push({
          itemId,
          reason: err?.response?.data?.message || 'Could not mark this item sold off-platform',
        });
      }
    }
    inMutationFlight.current = false;

    settleItemsRefresh();
    queryClient.invalidateQueries({ queryKey: ['off-platform-usage'] });
    setSelectedItems(new Set());

    if (succeeded.length > 0) {
      showToast(`Marked ${succeeded.length} item${succeeded.length !== 1 ? 's' : ''} sold off-platform`, 'success');
    }

    if (failed.length > 0) {
      setBulkErrorData({
        title: succeeded.length > 0 ? 'Some items could not be marked sold' : 'Could not mark items sold off-platform',
        message: `${failed.length} item${failed.length !== 1 ? 's' : ''} could not be marked sold off-platform.`,
        errors: failed,
        itemCount: failed.length,
      });
      setBulkErrorModalOpen(true);
    }

    if (succeeded.length === 0) {
      // Nothing succeeded -- throw so BulkStatusModal shows an inline error and stays open
      // (mirrors the existing bulkUpdateMutation onError behavior for an all-fail response).
      throw new Error(failed[0]?.reason || 'Failed to mark items sold off-platform');
    }
  };

  const handleBulkPrice = async (priceType: 'fixed' | 'discount', value: number) => {
    bulkUpdateMutation.mutate({
      itemIds: Array.from(selectedItems),
      operation: 'price',
      priceType,
      value,
    });
    setBulkPriceModalOpen(false);
  };

  const handleEbayExport = async () => {
    try {
      setEbayExporting(true);
      const itemIdParam = selectedItems.size > 0 ? `&itemIds=${Array.from(selectedItems).join(',')}` : '';
      const response = await api.get(`/sales/${saleId}/ebay-export?photoMode=${ebayPhotoMode}${itemIdParam}`, {
        responseType: 'blob',
      });

      // Create download link
      const url = window.URL.createObjectURL(new Blob([response.data]));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `ebay-export-${new Date().toISOString().split('T')[0]}.csv`);
      document.body.appendChild(link);
      link.click();
      link.parentNode?.removeChild(link);
      window.URL.revokeObjectURL(url);

      showToast('CSV ready. Upload to eBay Seller Hub → Bulk Listings.', 'success');
      setEbayExportOpen(false);
    } catch (error: any) {
      // The request uses responseType 'blob', so read the server's real message back out of the Blob.
      const body = await readExportError(error);
      if (error.response?.status === 403 && body.code === 'TIER_REQUIRED') {
        // Stale or unknown tier on the client: switch the modal to the upgrade message
        setEbayTierBlocked(true);
        showToast(body.message || 'eBay export requires a PRO or TEAMS subscription.', 'error');
      } else {
        showToast(body.message || 'Failed to export to eBay', 'error');
      }
    } finally {
      setEbayExporting(false);
    }
  };

  // The export request uses responseType 'blob', so an error body arrives as a Blob. Read it back into JSON
  // so the organizer sees the server's real message (tier, ownership, no matching items) instead of a generic failure.
  const readExportError = async (error: any): Promise<{ message?: string; code?: string }> => {
    const data = error?.response?.data;
    try {
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        return JSON.parse(await data.text());
      }
    } catch {
      /* not JSON: fall through to the generic message */
    }
    return data && typeof data === 'object' ? data : {};
  };

  // The selection travels in the GET query string, so the server caps it (csvExportController MAX_EXPORT_ITEM_IDS).
  const QUICKBOOKS_MAX_SELECTED = 250;

  const handleQuickbooksExport = async () => {
    if (selectedItems.size > QUICKBOOKS_MAX_SELECTED) {
      showToast(
        `Select ${QUICKBOOKS_MAX_SELECTED} items or fewer, or clear the selection to export all available items.`,
        'error'
      );
      return;
    }
    try {
      setQuickbooksExporting(true);
      // Route is /api/organizers/export/csv (plural). With a selection, export exactly those items; otherwise export
      // the available items, which is what the modal promises.
      const params: Record<string, string> = { saleId: String(saleId), format: 'quickbooks' };
      if (selectedItems.size > 0) {
        params.itemIds = Array.from(selectedItems).join(',');
      } else {
        params.status = 'AVAILABLE';
      }
      const response = await api.get('/organizers/export/csv', {
        params,
        responseType: 'blob',
      });

      // Create download link
      const url = window.URL.createObjectURL(new Blob([response.data]));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `quickbooks-export-${new Date().toISOString().split('T')[0]}.csv`);
      document.body.appendChild(link);
      link.click();
      link.parentNode?.removeChild(link);
      window.URL.revokeObjectURL(url);

      showToast('CSV ready. Import into QuickBooks.', 'success');
      setQuickbooksExportOpen(false);
    } catch (error: any) {
      const body = await readExportError(error);
      if (error.response?.status === 403 && body.code === 'TIER_REQUIRED') {
        // Stale or unknown tier on the client: switch the modal to the upgrade message
        setQuickbooksTierBlocked(true);
        showToast(body.message || 'QuickBooks export requires a PRO or TEAMS subscription.', 'error');
      } else {
        showToast(body.message || 'Failed to export to QuickBooks', 'error');
      }
    } finally {
      setQuickbooksExporting(false);
    }
  };

  // Regular mode: fire off background pipeline same as rapidfire
  // RapidCapture already reset its photos state before calling this
  const handleRegularAnalyze = (capturedPhotos: { blob: Blob; previewUrl: string }[]) => {
    if (capturedPhotos.length === 0) return;

    const appendId = addingToItemIdRef.current;
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    if (!appendId) {
      // Normal mode: add cover thumbnail to carousel immediately
      setRapidItems((prev) => [
        ...prev,
        { id: tempId, thumbnailUrl: capturedPhotos[0].previewUrl, draftStatus: 'DRAFT' },
      ]);
      registerTempItem(tempId); // only new-item creations can later be an append target
    }
    // Append mode: skip temp entry: target item is already in rapidItems

    // Non-blocking background pipeline
    // appendId non-null → appends to existing item; null → creates new item
    processAndUploadRapidPhoto(
      capturedPhotos[0],
      tempId,
      appendId,
      capturedPhotos.slice(1)
    );
  };

  // Background upload handler for rapidfire photos: called async from onPhotoCapture
  // Processes one photo: enhance → crop → quality check → upload
  // On success: swaps temp ID with real itemId
  // Does NOT block the camera; runs in background
  // lightingAnswered: the organizer already answered the lighting question for this capture (see answerLighting)
  const processAndUploadRapidPhoto = async (
    photo: CameraPhoto<Blob>,
    tempId: string,
    appendToItemId: string | null,
    additionalPhotos: CameraPhoto<Blob>[] = [],
    lightingAnswered = false
  ): Promise<void> => {
    const photos = [photo, ...additionalPhotos];
    let heldForLighting = false;
    let target = appendToItemId;
    let savedTo: string | null = null; // the item, once it is known to exist
    let failure = '';
    try {
      if (appendToItemId) sameItemAs.current.set(tempId, appendToItemId);
      cameraPhotos.current.start(photo.previewUrl, appendToItemId);
      additionalPhotos.forEach((p) => cameraPhotos.current.start(p.previewUrl, appendToItemId ?? tempId));

      // Phase 3: On-device processing pipeline
      let processedBlob = photo.blob;
      let autoEnhanced = false;

      // 1. Auto-enhance (non-blocking)
      const enhanced = await autoEnhanceImage(photo.blob);
      processedBlob = enhanced.blob;
      autoEnhanced = enhanced.enhanced;

      // 2. Crop to 4:3
      processedBlob = await cropTo4x3(processedBlob);

      // 3. Check quality with tiered system
      const quality = lightingAnswered ? null : await checkImageQuality(processedBlob);
      if (discardedTempIds.current.has(tempId)) return; // deleted while processing

      // Handle tiered quality response. Tier 2 and 3 wait for the organizer's decision; the
      // capture's own photos and target are queued under its temp id (never shared page state).
      // The question lives in the camera: with the camera closed nobody can answer it, so the photo goes ahead.
      if (quality && quality.tier !== 1 && cameraOpenRef.current) {
        const entry: QualityReviewEntry<Blob> = {
          captureId: tempId,
          blob: photo.blob,
          appendToItemId,
          tier: quality.tier,
          photoKey: photo.previewUrl,
          otherPhotos: additionalPhotos,
        };
        heldCaptures.current.set(tempId, entry);
        setQualityQueue((q) => enqueueQualityReview(q, entry));
        heldForLighting = true;
        return; // Stop processing, wait for user action
      }
      // Tier 1: No warning, proceed to upload

      // 4. Upload
      // Bug fix (2026-07-03): wait for the target item's real id if it's still a
      // temp- placeholder instead of racing it (see tempItemResolvers doc above).
      const resolvedAppendId = appendToItemId ? await resolveAppendTargetId(appendToItemId, tempId) : null;
      if (discardedTempIds.current.has(tempId)) return;
      if (resolvedAppendId) {
        savedTo = resolvedAppendId;
        try {
          // Append photo to existing item
          const fd = new FormData();
          fd.append('photos', processedBlob, 'rapidfire.jpg');
          fd.append('saleId', saleId as string);
          const uploadRes = await postWithRetry('/upload/sale-photos', fd, {
            headers: { 'Content-Type': 'multipart/form-data' },
          });
          const urls: string[] = uploadRes.data?.urls || uploadRes.data || [];
          if (!urls[0]) throw new Error('Upload failed');
          // Append URL to existing item
          await inTurn(resolvedAppendId, () => postWithRetry(`/items/${resolvedAppendId}/photos`, { url: urls[0] }));
          cameraPhotos.current.settle(photo.previewUrl, { itemId: resolvedAppendId, url: urls[0], madeItem: false });
          // Update target item's photo count and remove the orphan temp entry
          setRapidItems((prev) =>
            prev
              .filter((item) => item.id !== tempId)
              .map((item) =>
                item.id === resolvedAppendId
                  ? { ...item, photoUrls: [...(item.photoUrls || []), urls[0]] }
                  : item
              )
          );
        } finally {
          failure = await attachAdditionalPhotos(resolvedAppendId, additionalPhotos);
        }
      } else {
        if (appendToItemId) {
          // The item it was meant for was left out (see leftOutItems), so this capture is the item now.
          target = null;
          cameraPhotos.current.start(photo.previewUrl, null);
          additionalPhotos.forEach((p) => cameraPhotos.current.start(p.previewUrl, tempId));
          setRapidItems((prev) =>
            prev.some((i) => i.id === tempId)
              ? prev
              : [...prev, { id: tempId, thumbnailUrl: photo.previewUrl, draftStatus: 'DRAFT' }]
          );
          if (addingToItemIdRef.current === appendToItemId) {
            addingToItemIdRef.current = tempId;
            setAddingToItemId(tempId);
          }
        }
        // Create new item
        const fd = new FormData();
        fd.append('image', processedBlob, 'rapidfire.jpg');
        fd.append('saleId', saleId as string);
        fd.append('autoEnhanced', autoEnhanced ? 'true' : 'false');
        // Consignor-scoped capture session (2026-09-25): read via ref to avoid a stale
        // closure in this async pipeline.
        if (scopedConsignorRef.current) {
          fd.append('consignorId', scopedConsignorRef.current.id);
        }

        const res = await api.post('/upload/rapidfire', fd, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });

        const { itemId, photoUrl } = res.data;
        if (await removeDiscardedUpload(tempId, itemId, photoUrl)) return;
        savedTo = itemId;
        cameraPhotos.current.settle(photo.previewUrl, photoUrl ? { itemId, url: photoUrl, madeItem: true } : null);

        // Swap temp id for real DB item id
        setRapidItems((prev) =>
          prev.map((item) =>
            item.id === tempId
              ? { ...item, id: itemId, draftStatus: 'DRAFT', thumbnailUrl: item.thumbnailUrl ?? photo.previewUrl, photoUrls: photoUrl ? [photoUrl] : [photo.previewUrl], autoEnhanced }
              : item
          )
        );
        resolveTempItem(tempId, itemId); // unblocks any append call already waiting on this temp id

        // If user tapped + on this item while it was still temp-, update the ref to the real ID
        if (addingToItemIdRef.current === tempId) {
          addingToItemIdRef.current = itemId;
          setAddingToItemId(itemId);
          // Hold the backend 4.5s auto-analysis debounce: user is adding more photos
          api.post(`/items/${itemId}/hold-analysis`).catch(() => {}); // fire-and-forget
        }

        // Invalidate caches for item lists
        queryClient.invalidateQueries({ queryKey: ['items', saleId] });

        // Poll for auto-analysis completion
        pollForAI(itemId);

        // Upload additional photos (regular mode multi-photo items)
        failure = await attachAdditionalPhotos(itemId, additionalPhotos);
      }
    } catch (err: any) {
      // Bug fix (2026-07-03): this previously only console.error'd in dev builds -- in
      // production the real cause (status code, response body, network vs HTTP error)
      // was completely invisible, which is why "2 items worked then it failed again"
      // couldn't be diagnosed further without guessing. Sentry.captureException here
      // (with replaysOnErrorSampleRate already at 1.0 in sentry.client.config.ts) means
      // the next occurrence comes with a full session replay + real error details
      // instead of another generic toast with no evidence behind it.
      if (discardedTempIds.current.has(tempId)) return; // nothing to report for a deleted capture
      console.error('[rapidfire] Background upload failed:', err);
      Sentry.captureException(err, {
        tags: { feature: 'rapidfire-upload' },
        extra: {
          status: err?.response?.status,
          responseData: err?.response?.data,
          hasResponse: !!err?.response,
          tempId,
          appendToItemId: appendToItemId ?? null,
        },
      });

      failure = uploadErrorMessage(err);

      // If this was a create-new-item call -- unblock any append
      // already waiting on this tempId instead of leaving it to time out. See
      // rejectTempItem doc above (Sentry FINDASALE-NEXTJS-T/V, 2026-07-18).
      rejectTempItem(tempId, `This item couldn't be created: ${failure}`);
    } finally {
      // Photos held for the lighting question are settled by its answer.
      if (!heldForLighting) {
        const missing = photos.filter((p) => !cameraPhotos.current.isOver(p.previewUrl));
        const discarded = discardedTempIds.current.has(tempId) || (!!savedTo && discardedItemIds.current.has(savedTo));
        const wanted =
          failure && !discarded ? missing.filter((p) => !cameraPhotos.current.isAskedBack(p.previewUrl)) : [];
        const kept = hasLeft.current ? [] : wanted;
        missing.filter((p) => !kept.includes(p)).forEach((p) => forgetCameraPhoto(p.previewUrl));
        if (kept.length > 0) keepForRetry(tempId, kept, savedTo ?? target, failure);
        else if (failure) setRapidItems((prev) => prev.filter((i) => i.id !== tempId));
        if (wanted.length > 0) {
          showToast(
            `Photo failed: ${failure}` +
              (kept.length === 0
                ? ''
                : `${/[.!?]$/.test(failure) ? '' : '.'} ${kept.length === 1 ? 'It is' : 'They are'} kept: tap ⚠ or Try again.`),
            'error'
          );
        }
      }
    }
  };

  // Failed photos keep their place in the strip, with the reason, until they are sent again or deleted.
  const keepForRetry = (tempId: string, photos: CameraPhoto<Blob>[], target: string | null, reason: string) => {
    // The item itself may be saved already, with only these photos missing. Then they need an entry of their own.
    const id = resolvedTempIds.current[tempId] ? `${tempId}-rest` : tempId;
    keptPhotos.current.set(id, { photos, target });
    if (target) sameItemAs.current.set(id, target);
    // Its own picture: closing the camera drops the one it was captured with.
    const thumbnailUrl = URL.createObjectURL(photos[0].blob);
    setRapidItems((prev) => {
      const entry: RapidItem = { id, thumbnailUrl, draftStatus: 'DRAFT', aiError: reason };
      return prev.some((i) => i.id === id) ? prev.map((i) => (i.id === id ? { ...i, ...entry } : i)) : [...prev, entry];
    });
  };

  // "Try again" sends everything that failed: no signal rarely stops just one photo, and a photo may need another's item.
  const retryKeptPhotos = () => {
    const isGone = (target: string) => {
      const id = itemBehind(target);
      return discardedTempIds.current.has(id) || discardedItemIds.current.has(resolvedTempIds.current[id] ?? id);
    };
    const again = Array.from(keptPhotos.current, ([id, { photos, target }]) => ({
      id,
      photos,
      target: target && isGone(target) ? null : target, // its item was deleted: it becomes one itself
    }));
    keptPhotos.current.clear();
    const ids = new Set(again.map((a) => a.id));
    setRapidItems((prev) => prev.map((i) => (ids.has(i.id) ? { ...i, aiError: undefined } : i)));
    again.forEach(({ id, target }) => {
      if (target) return;
      sameItemAs.current.delete(id);
      registerTempItem(id);
    });
    again.forEach(({ id, photos: [first, ...others], target }) => {
      void processAndUploadRapidPhoto(first, id, target, others, true);
    });
  };

  // Adds an item's other photos (regular mode), one at a time. After one that fails the next still goes.
  // Returns why the last one failed, or an empty string.
  const attachAdditionalPhotos = async (itemId: string, photos: CameraPhoto<Blob>[]): Promise<string> => {
    let failure = '';
    for (const addPhoto of photos) {
      if (discardedItemIds.current.has(itemId)) return ''; // the item was deleted meanwhile
      if (cameraPhotos.current.isAskedBack(addPhoto.previewUrl)) continue; // Retake came before its turn
      try {
        const cappedBlob = await capImageDimensions(addPhoto.blob);
        const fd = new FormData();
        fd.append('photos', cappedBlob, 'regular-capture.jpg');
        fd.append('saleId', saleId as string);
        const uploadRes = await postWithRetry('/upload/sale-photos', fd, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        const urls: string[] = uploadRes.data?.urls || uploadRes.data || [];
        if (!urls[0]) throw new Error('Upload failed');
        await inTurn(itemId, () => postWithRetry(`/items/${itemId}/photos`, { url: urls[0] }));
        cameraPhotos.current.settle(addPhoto.previewUrl, { itemId, url: urls[0], madeItem: false });
        setRapidItems((prev) =>
          prev.map((i) => (i.id === itemId ? { ...i, photoUrls: [...(i.photoUrls || []), urls[0]] } : i))
        );
      } catch (addErr) {
        if (discardedItemIds.current.has(itemId)) return '';
        if (process.env.NODE_ENV !== 'production') console.error('[regular] Additional photo upload failed:', addErr);
        failure = uploadErrorMessage(addErr);
      }
    }
    return failure;
  };

  // Rapidfire mode handler: simplified after S305 refactor
  // Background uploads now happen in onPhotoCapture as photos are captured
  // This handler just closes the camera when user taps "Done"
  const handleRapidCameraComplete = async (photos: { blob: Blob; previewUrl: string }[]) => {
    // Release auto-analysis hold for the current item if we're in add-mode when camera closes
    if (addingToItemIdRef.current && !addingToItemIdRef.current.startsWith('temp-')) {
      api.post(`/items/${addingToItemIdRef.current}/release-analysis`).catch(() => {});
    }
    setAddingToItemId(null);
    addingToItemIdRef.current = null;

    // Close camera: uploads already happened in background via onPhotoCapture
    setCameraOpen(false);
  };

  // The upload is over. If the photo is on no item, there is nothing to ask about and nothing to take back;
  // if it is on one, this changes nothing.
  const forgetCameraPhoto = (key: string) => {
    if (cameraPhotos.current.settle(key, null)) cameraPersonCheck.forget(key);
  };

  // Retake on a photo that failed to upload and is kept for another try.
  const dropKeptPhoto = (key: string) => {
    Array.from(keptPhotos.current).forEach(([id, { photos, target }]) => {
      const rest = photos.filter((p) => p.previewUrl !== key);
      if (rest.length === photos.length) return;
      if (rest.length > 0) {
        keptPhotos.current.set(id, { photos: rest, target });
        const thumbnailUrl = URL.createObjectURL(rest[0].blob);
        setRapidItems((prev) => prev.map((i) => (i.id === id ? { ...i, thumbnailUrl } : i)));
      } else {
        keptPhotos.current.delete(id);
        setRapidItems((prev) => prev.filter((i) => i.id !== id));
      }
      forgetCameraPhoto(key);
    });
  };

  // "Retake" on the person notice. The camera stays open for the new shot.
  const handlePersonRetake = async (key: string) => {
    cameraPhotos.current.askBack(key);
    dropKeptPhoto(key);
    const uploaded = await cameraPhotos.current.whereIs(key);
    if (!uploaded) {
      // It was stopped before it reached an item.
      if (cameraPhotos.current.isAskedBack(key)) showToast('Photo removed. Take it again when you are ready.', 'success');
      return;
    }
    const { itemId, url, madeItem } = uploaded;
    // Leave the item alone if more photos are being added to it.
    const inUse = () =>
      addingToItemIdRef.current === itemId ||
      cameraPhotos.current.pendingTargets().some((t) => (resolvedTempIds.current[t] ?? t) === itemId);
    try {
      const done = await takeBackPhoto(api, itemId, url, () => madeItem && !inUse());
      if (done.do === 'nothing') return;
      if (done.do === 'deleteItem') removeFromCarousel([itemId]);
      if (done.do === 'removePhoto') {
        setRapidItems((prev) =>
          prev.map((i) => {
            if (i.id !== itemId) return i;
            const photoUrls = (i.photoUrls || []).filter((u) => u !== url);
            // The strip must not go on showing the photo that was just taken off.
            const wasCover = i.thumbnailUrl === key || i.photoUrls?.[0] === url;
            return { ...i, photoUrls, thumbnailUrl: wasCover ? photoUrls[0] : i.thumbnailUrl };
          })
        );
      }
      queryClient.invalidateQueries({ queryKey: ['items', saleId] });
      showToast(
        done.do === 'removePhoto' && addingToItemIdRef.current !== itemId
          ? 'Photo removed. Tap + on the item to take it again.'
          : 'Photo removed. Take it again when you are ready.',
        'success'
      );
    } catch (err: any) {
      showToast(err?.response?.data?.message || "That photo couldn't be removed. Open the item to delete it.", 'error');
    }
  };

  // The answer to the lighting question, for one capture. It decides about the dim photo only: the item's other
  // photos always go on to the item ("skip" is the one that leaves the whole item out).
  const answerLighting = (entry: QualityReviewEntry<Blob>, answer: 'use' | 'retake' | 'skip') => {
    if (!heldCaptures.current.delete(entry.captureId)) return; // answered already
    setQualityQueue((q) => removeQualityReview(q, entry.captureId));
    const [first, ...others] = photosAfterAnswer(entry, answer);
    if (answer !== 'use') {
      const kept = [first, ...others];
      heldPhotos(entry).filter((p) => !kept.includes(p)).forEach((p) => forgetCameraPhoto(p.previewUrl));
    }
    if (!first) {
      // Nothing left to upload: drop the temp entry and unblock any photo waiting to append to it
      // (after "Retake" that photo starts the item, see leftOutItems). Camera remains open.
      setRapidItems((prev) => prev.filter((item) => item.id !== entry.captureId));
      if (!entry.appendToItemId) {
        if (answer === 'retake') leftOutItems.current.add(entry.captureId);
        rejectTempItem(entry.captureId, 'The photo for this item was not used.');
      }
      return;
    }
    if (answer === 'retake') {
      setRapidItems((prev) =>
        prev.map((item) => (item.id === entry.captureId ? { ...item, thumbnailUrl: first.previewUrl } : item))
      );
      const count = others.length + 1;
      showToast(
        `Dark photo left out. Your other ${count === 1 ? 'photo of this item is' : `${count} photos of this item are`} kept. ` +
          (entry.appendToItemId ? 'Take it again when you are ready.' : 'Tap + on the item to take it again.'),
        'info'
      );
    }
    void processAndUploadRapidPhoto(first, entry.captureId, entry.appendToItemId, others, true);
  };

  // Poll for auto-analysis draft completion (draftStatus: DRAFT → PENDING_REVIEW)
  const pollForAI = (itemId: string) => {
    let attempts = 0;
    const maxAttempts = 10; // 30 seconds (3s * 10)

    const poll = setInterval(async () => {
      // Bug fix (2026-08-11): don't advance the timeout clock (or even hit the API)
      // while this item is the one currently being added to via "+" -- the backend
      // deliberately holds analysis for it (hold-analysis / heldAnalysisItems), so
      // treating that intentional pause as "stuck" produced a false "taking longer
      // than expected" toast before the organizer had even finished shooting.
      if (addingToItemIdRef.current === itemId) {
        return;
      }
      attempts++;
      try {
        const res = await api.get(`/items/${itemId}`);
        const item = res.data;

        // Error: auto-analysis failed (aiErrorLog is set). Checked BEFORE the success
        // branch: an AI-total-failure item now advances to PENDING_REVIEW with a diagnostic
        // aiErrorLog and a placeholder title, so the success check alone would mis-report it
        // as "Tagged". Keep it in the needs-attention (DRAFT + aiError) state so the ⚠ badge
        // shows and the thumbnail is tappable for manual fill.
        if (item.aiErrorLog && Array.isArray(item.aiErrorLog) && item.aiErrorLog.length > 0) {
          clearInterval(poll);
          setRapidItems((prev) =>
            prev.map((i) =>
              i.id === itemId ? { ...i, aiError: 'Auto-tagging failed. Fill in manually' } : i
            )
          );
          return;
        }

        // Success: auto-analysis identified the item
        if (item.draftStatus === 'PENDING_REVIEW' && item.title) {
          clearInterval(poll);
          setRapidItems((prev) =>
            prev.map((i) =>
              i.id === itemId
                ? { ...i, draftStatus: 'PENDING_REVIEW', title: item.title, category: item.category }
                : i
            )
          );
          showToast(`Tagged: "${item.title}"`, 'success');
          return;
        }

        // Timeout: After 30s, stop polling and surface a needs-attention state so the
        // item isn't stranded silently. An item can reach here with NO aiErrorLog (backend
        // never explicitly failed it) and NO title (never completed): previously this left
        // it permanently stuck in DRAFT with zero visible error signal, invisible to both the
        // organizer and the PreviewModal's aiErrored check (confirmed live prod item
        // cmsges1sr003oqp8qhjis0xc0: aiErrorLog null, isAiTagged false, created 2026-08-05
        // 18:16, never advanced). Setting aiError here mirrors the explicit-failure branch
        // above so the amber badge/retry UI actually shows for this case too.
        if (attempts >= maxAttempts) {
          clearInterval(poll);
          setRapidItems((prev) =>
            prev.map((i) =>
              i.id === itemId
                ? { ...i, aiError: 'Auto-tagging is taking longer than expected. Tap to review and fill in manually.' }
                : i
            )
          );
          return;
        }
      } catch (e: any) {
        // Deleted item (404) or persistent failure: stop polling.
        if (e?.response?.status === 404 || attempts >= maxAttempts) {
          clearInterval(poll);
          return;
        }
        // Network error during poll: continue polling, don't fail
        console.warn('[pollForAI] Network error, continuing:', e);
      }
    }, 3000); // Poll every 3 seconds
  };

  const handleCategoryChange = (newCategory: string) => {
    setFormData((prev) => ({
      ...prev,
      category: normalizeToArray(newCategory, CATEGORIES),
    }));
  };

  const handleConditionChange = (newCondition: string) => {
    setFormData((prev) => ({
      ...prev,
      condition: normalizeToArray(newCondition, CONDITIONS),
      // A grade only applies to used goods; a new item has no stored grade to preserve.
      conditionGrade: showRowGradePicker(newCondition) ? prev.conditionGrade : '',
    }));
  };

  // S724 closure fix: accepts the final transcript as a parameter so we no longer
  // depend on React state being flushed before the call. handleVoiceToggle passes
  // the value straight from stopListening's return.
  const handleVoiceExtract = async (finalTranscript: string) => {
    if (!finalTranscript.trim()) {
      showToast('No speech detected. Try again.', 'error');
      return;
    }

    setVoiceLoading(true);
    try {
      const response = await api.post('/voice/extract', { transcript: finalTranscript });
      const { name, category, estimatedPrice } = response.data;

      setFormData((prev) => ({
        ...prev,
        title: name || prev.title,
        category: category || prev.category,
        price: estimatedPrice && !prev.price ? estimatedPrice.toString() : prev.price,
      }));

      showToast(`Heard: "${finalTranscript}"`, 'success');
    } catch (error) {
      if (process.env.NODE_ENV !== 'production') console.error('[voice] Error extracting data:', error);
      showToast('Failed to process voice input', 'error');
    } finally {
      setVoiceLoading(false);
    }
  };

  const handleVoiceToggle = async () => {
    if (isListening) {
      // Closure-safe: stopListening returns the final accumulated transcript.
      // The previous setTimeout(..., 500) hack was a workaround for the same race.
      const finalTranscript = await stopListening();
      handleVoiceExtract(finalTranscript);
    } else {
      await startListening();
    }
  };

  // Drops deleted items from the camera carousel and leaves add-mode if it targeted one of them.
  const removeFromCarousel = (ids: string[]) => {
    const gone = new Set(ids);
    ids.forEach((id) => discardedItemIds.current.add(id));
    ids.flatMap((id) => cameraPhotos.current.keysOn(id)).forEach((key) => cameraPersonCheck.forget(key));
    setRapidItems((prev) => prev.filter((i) => !gone.has(i.id)));
    if (addingToItemIdRef.current && gone.has(addingToItemIdRef.current)) {
      addingToItemIdRef.current = null;
      setAddingToItemId(null);
    }
  };

  // An upload finished for a capture the organizer already deleted: remove the item it created.
  // If that fails, put the item back in the carousel so it is not left behind unseen.
  const removeDiscardedUpload = async (tempId: string, itemId: string, photoUrl?: string): Promise<boolean> => {
    if (!discardedTempIds.current.has(tempId)) return false;
    try {
      await api.delete(`/items/${itemId}`);
    } catch (err: any) {
      showToast(err?.response?.data?.message || 'Failed to delete item', 'error');
      setRapidItems((prev) => [
        ...prev,
        { id: itemId, draftStatus: 'DRAFT', thumbnailUrl: photoUrl, photoUrls: photoUrl ? [photoUrl] : [] },
      ]);
    }
    queryClient.invalidateQueries({ queryKey: ['items', saleId] });
    return true;
  };

  // PreviewModal delete. Saved items are deleted on the server (rejects on failure, so the modal
  // stays open and the item stays listed; deleteMutation shows the toast). A capture with no server
  // item yet is discarded locally, and any upload still in flight for it is cleaned up.
  const handleDeleteDraft = async (itemId: string) => {
    const serverId = itemId.startsWith('temp-') ? resolvedTempIds.current[itemId] : itemId;
    if (serverId) {
      await deleteMutation.mutateAsync(serverId);
      return;
    }
    discardedTempIds.current.add(itemId);
    rejectTempItem(itemId, 'The item this photo was for was deleted.');
    const held = heldCaptures.current.get(itemId);
    const mine = held ? heldPhotos(held) : keptPhotos.current.get(itemId)?.photos ?? [];
    mine.forEach((p) => forgetCameraPhoto(p.previewUrl));
    heldCaptures.current.delete(itemId);
    keptPhotos.current.delete(itemId);
    setQualityQueue((q) => removeQualityReview(q, itemId));
    removeFromCarousel([itemId]);
  };

  /**
   * Re-analyze from the PreviewModal error banner (capture-page carousel).
   * Re-runs the same Smart tagging pipeline as review.tsx's handleReanalyze,
   * on this item's already-stored photos (no re-upload). On success, updates
   * the item's title/category in rapidItems and clears the aiError/aiErrorLog
   * flags so the error banner clears. On failure, surfaces a real message
   * back into PreviewModal via reanalyzeErrors instead of the previous no-op.
   */
  const handleReanalyzeFromPreview = async (itemId: string) => {
    if (reanalyzingIds.has(itemId)) return;

    setReanalyzeErrors((prev) => {
      const next = new Map(prev);
      next.delete(itemId);
      return next;
    });
    setReanalyzingIds((prev) => new Set(prev).add(itemId));

    try {
      const res = await api.post(`/items/${itemId}/reanalyze`);
      const updated = res.data?.item;

      setRapidItems((prev) =>
        prev.map((i) =>
          i.id !== itemId
            ? i
            : {
                ...i,
                title: updated?.title ?? i.title,
                category: updated?.category ?? i.category,
                // Clear error state now that re-analysis succeeded.
                aiError: undefined,
                aiErrorLog: undefined,
              }
        )
      );
      showToast('Suggestions refreshed from your photos.', 'success');
    } catch (err: any) {
      const code = err?.response?.data?.code;
      let message = err?.response?.data?.message || 'Re-analyze failed. Try again.';
      if (code === 'AI_QUOTA_EXCEEDED') {
        message = err?.response?.data?.message || 'Monthly re-analyze limit reached.';
      } else if (code === 'NO_PHOTOS') {
        message = 'Add a photo before re-analyzing.';
      } else if (code === 'AI_UNAVAILABLE') {
        message = 'Smart tagging is temporarily unavailable. Try again shortly.';
      } else if (code === 'PHOTO_DOWNLOAD_FAILED') {
        message = "We couldn't load this item's photos. Try again in a moment.";
      }
      setReanalyzeErrors((prev) => new Map(prev).set(itemId, message));
    } finally {
      setReanalyzingIds((prev) => {
        const next = new Set(prev);
        next.delete(itemId);
        return next;
      });
    }
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-white dark:bg-gray-800 py-8">
        <div className="max-w-6xl mx-auto px-4">
          <Skeleton className="h-10 w-48 mb-8" />
          <div className="space-y-4">
            <Skeleton className="h-64 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        </div>
      </div>
    );
  }

  // Only when there is nothing to show: a failed background refetch keeps the loaded page.
  if (saleError && !sale) {
    return (
      <>
        <Head>
          <title>Add Items - FindA.Sale</title>
        </Head>
        <main className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
          <div className="max-w-6xl mx-auto px-4">
            <div
              role="alert"
              className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-6"
            >
              <h1 className="text-xl font-bold text-red-800 dark:text-red-100 mb-2">
                Couldn&apos;t load this sale
              </h1>
              <p className="text-red-700 dark:text-red-200 text-sm mb-4">
                Check your connection and try again.
              </p>
              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  type="button"
                  onClick={() => refetchSale()}
                  disabled={saleFetching}
                  className="min-h-[44px] bg-red-600 hover:bg-red-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors text-sm disabled:opacity-50"
                >
                  {saleFetching ? 'Retrying...' : 'Retry'}
                </button>
                <Link
                  href="/organizer/dashboard"
                  className="inline-flex items-center justify-center min-h-[44px] py-2 px-4 rounded-lg border border-warm-300 dark:border-gray-600 text-warm-700 dark:text-warm-300 font-semibold text-sm"
                >
                  Back to dashboard
                </Link>
              </div>
            </div>
          </div>
        </main>
      </>
    );
  }

  finishUploads.current = () => {
    heldCaptures.current.forEach((entry) => answerLighting(entry, 'use'));
    retryKeptPhotos();
    const addingTo = addingToItemIdRef.current;
    if (addingTo && !addingTo.startsWith('temp-')) api.post(`/items/${addingTo}/release-analysis`).catch(() => {});
    addingToItemIdRef.current = null;
  };

  // Every change to the kept photos also changes the strip, so this is up to date on each render.
  const keptCount = Array.from(keptPhotos.current.values()).reduce((n, k) => n + k.photos.length, 0);

  // Feature #75: Calculate tier-aware max photos per item
  // SIMPLE tier: 5 photos (10 for ala carte sales)
  // PRO tier: 10 photos
  // TEAMS/ENTERPRISE: 20 photos (UI cap, backend allows unlimited)
  const maxPhotosPerItem = (() => {
    const isAlaCarte = sale?.purchaseModel === 'ALA_CARTE';
    const tier = orgTier || 'SIMPLE';

    if (tier === 'PRO') return 10;
    if (tier === 'TEAMS') return 20;
    // SIMPLE: 5 normally, 10 for ala carte
    return isAlaCarte ? 10 : 5;
  })();

  return (
    <>
      <Head>
        <title>{`${sale?.title ? `Add Items to ${sale.title ?? ''}` : 'Add Items'} - FindA.Sale`}</title>
      </Head>

      <main className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
        <div className="max-w-6xl mx-auto px-4">
          <VerifyEmailToPublishBanner className="mb-4" />
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-warm-200 dark:border-gray-700 p-6 mb-8">
            <h1 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-1">
              Add Items
            </h1>
            {saleLoading ? (
              <Skeleton className="h-5 w-48 mb-1" />
            ) : sale?.title && (
              <p className="text-amber-700 dark:text-amber-400 font-medium text-base mb-1">
                {sale.title}
              </p>
            )}
            {/* Draft banner (2026-10-13): items added here stay hidden until the sale itself is
                published. Publishing happens on edit-sale, which asks first when the sale is empty. */}
            {!saleLoading && sale?.status === 'DRAFT' && typeof saleId === 'string' && (
              <div
                role="status"
                className="mt-3 mb-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-lg border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-4"
              >
                <div className="min-w-0">
                  <p className="font-semibold text-amber-900 dark:text-amber-100">
                    This sale is a draft, not visible to shoppers
                  </p>
                  <p className="text-sm text-amber-800 dark:text-amber-200">
                    Add your items, then publish the sale when you&apos;re ready.
                  </p>
                </div>
                <Link
                  href={`/organizer/edit-sale/${saleId}?publish=1`}
                  className="inline-flex items-center justify-center min-h-[44px] px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold text-sm transition-colors flex-shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-800"
                >
                  Publish sale
                </Link>
              </div>
            )}
            <p className="text-warm-600 dark:text-warm-400 mb-1">
              {items.length > 0 && (
                <>
                  {itemSearch.trim()
                    ? `Showing ${filteredItems.length} of ${items.length} items`
                    : `${items.length} item${items.length !== 1 ? 's' : ''} `}
                  {' '}
                  {publishedCount > 0 && (saleIsLive ? `• ${publishedCount} published` : `• ${publishedCount} approved (live when you publish the sale)`)}
                  {draftCount > 0 && `• ${draftCount} draft`}
                </>
              )}
              {items.length === 0 && !itemsError && (
                'Add items to your sale using camera capture, batch upload, manual entry, or CSV import.'
              )}
            </p>
            {/* Distinct error state (D-009 pattern, matches command-center.tsx / calendar.tsx):
                a fetch failure must never render identically to the legitimate empty state. */}
            {itemsError && (
              <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4 mt-2 mb-2">
                <p className="text-red-700 dark:text-red-200 text-sm font-semibold mb-2">
                  Couldn't load your items. Your items are still saved: this is just a display issue.
                </p>
                <button
                  onClick={() => refetchItems()}
                  className="bg-red-600 hover:bg-red-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors text-sm"
                >
                  Try Again
                </button>
              </div>
            )}
            {/* Moved below the item-count line to remove the dead-space top block (Patrick feedback 2026-08-02) */}
            <div className="mt-3 pt-3 border-t border-warm-100 dark:border-gray-700">
              <Link
                href={`/organizer/dashboard`}
                className="text-amber-700 hover:text-amber-800 dark:text-amber-400 dark:hover:text-amber-300 text-sm font-medium inline-flex items-center gap-1"
              >
                &larr; Back to dashboard
              </Link>
            </div>
          </div>

          {/* Consignor-scoped capture session banner (2026-09-25): visible for the whole
              session (any tab, camera open or closed) so it's never silently forgotten.
              Ends only via this button or the equivalent one inside the camera overlay. */}
          {scopedConsignor && (
            <div className="flex items-center justify-between gap-3 bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 rounded-lg px-4 py-3 mb-6">
              <p className="text-sm font-bold text-amber-800 dark:text-amber-300">
                Capturing for: {scopedConsignor.name}. Every item captured now is attributed to them automatically
              </p>
              <button
                onClick={endConsignorSession}
                className="flex-shrink-0 text-xs font-bold px-3 py-1.5 rounded-lg bg-white dark:bg-gray-800 border border-amber-400 dark:border-amber-600 text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-gray-700 transition-colors"
              >
                End Session
              </button>
            </div>
          )}

          {/* Tab Navigation: ordered by primary workflow */}
          <div className="flex gap-2 mb-6 flex-wrap">
            {(['camera', 'batch', 'manual'] as ActiveTab[]).map((tab) => (
              <button
                key={tab}
                onClick={() => {
                  setActiveTab(tab);
                  setFormData(emptyForm);
                }}
                className={`px-4 py-2 rounded-lg font-medium transition-all ${
                  activeTab === tab
                    ? 'bg-amber-600 text-white'
                    : 'bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-600 hover:border-amber-400'
                } ${tab === 'camera' ? 'sm:order-first order-first font-semibold text-base sm:text-base' : ''}`}
              >
                {tab === 'camera' ? '📷 Camera' : tab === 'batch' ? 'Batch Upload' : 'Manual Entry'}
              </button>
            ))}
            <button
              onClick={() => setCsvModalOpen(true)}
              className="px-4 py-2 rounded-lg font-medium bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-600 hover:border-amber-400 transition-all"
            >
              CSV Import
            </button>
            {typeof saleId === 'string' && saleId !== '' && (
              <Link
                href={`/organizer/card-intake/${encodeURIComponent(saleId)}`}
                className="inline-flex min-h-[44px] items-center px-4 py-2 rounded-lg font-medium bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-600 hover:border-amber-400 transition-all"
              >
                Import cards from a spreadsheet
              </Link>
            )}
            {typeof saleId === 'string' && saleId !== '' && (
              <TcgplayerSyncLink
                saleId={saleId}
                className="inline-flex min-h-[44px] items-center px-4 py-2 rounded-lg font-medium bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-600 hover:border-amber-400 transition-all"
              />
            )}
            {typeof saleId === 'string' && saleId !== '' && (
              <BulkLotsLink
                saleId={saleId}
                className="inline-flex min-h-[44px] items-center px-4 py-2 rounded-lg font-medium bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-600 hover:border-amber-400 transition-all"
              />
            )}
            <PriceBookLink className="inline-flex min-h-[44px] items-center px-4 py-2 rounded-lg font-medium bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-600 hover:border-amber-400 transition-all" />
            {typeof saleId === 'string' && saleId !== '' && (
              <AddKitButton
                saleId={saleId}
                className="inline-flex min-h-[44px] items-center px-4 py-2 rounded-lg font-medium bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-600 hover:border-amber-400 transition-all"
              />
            )}
            {typeof saleId === 'string' && saleId !== '' && (
              <CardScanLink
                saleId={saleId}
                className="inline-flex min-h-[44px] items-center px-4 py-2 rounded-lg font-medium bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-600 hover:border-amber-400 transition-all"
              />
            )}
          </div>

          {/* Manual Entry Tab */}
          {activeTab === 'manual' && (
            <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-hidden mb-8">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!formData.title.trim()) {
                    showToast('Title is required', 'error');
                    return;
                  }
                  if (formData.listingType === 'REVERSE_AUCTION') {
                    const problem = reverseAuctionProblem(
                      Math.round((parseFloat(formData.price) || 0) * 100),
                      dollarsToCents(formData.reverseDailyDrop),
                      dollarsToCents(formData.reverseFloorPrice),
                    );
                    if (problem) {
                      showToast(problem, 'error');
                      return;
                    }
                  }
                  createMutation.mutate();
                }}
              >
                {/* Photo strip: top, like a card thumbnail */}
                <div className="bg-warm-50 dark:bg-gray-900 border-b border-warm-200 dark:border-gray-700 p-4">
                  {formData.photoUrls.length > 0 ? (
                    <div className="flex gap-2 flex-wrap">
                      {formData.photoUrls.map((url, i) => (
                        <div key={i} className="relative w-20 h-20 rounded-lg overflow-hidden border border-warm-200 dark:border-gray-700">
                          <NextImage src={url} alt={`Photo ${i + 1}`} width={80} height={80} className="w-full h-full object-cover" unoptimized />
                          <button
                            type="button"
                            onClick={() => handleRemovePhoto(i)}
                            className="absolute top-0.5 right-0.5 bg-red-600 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs"
                            aria-label={`Remove photo ${i + 1}`}
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() => photoInputRef.current?.click()}
                        disabled={photoUploading}
                        className="w-20 h-20 rounded-lg border-2 border-dashed border-warm-300 dark:border-gray-600 flex items-center justify-center text-warm-400 dark:text-gray-500 hover:border-amber-400 transition-colors disabled:opacity-50 text-2xl"
                      >
                        {photoUploading ? '⏳' : '+'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => photoInputRef.current?.click()}
                      disabled={photoUploading}
                      className="w-full border-2 border-dashed border-warm-300 dark:border-gray-600 rounded-lg p-4 text-center hover:border-amber-400 transition-colors disabled:opacity-50"
                    >
                      {photoUploading ? (
                        <span className="text-warm-500 dark:text-warm-400 text-sm">Uploading...</span>
                      ) : (
                        <span className="text-warm-500 dark:text-warm-400 text-sm">📷 Add photos</span>
                      )}
                    </button>
                  )}
                  <input
                    ref={photoInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={async (e) => {
                      const files = e.target.files;
                      if (!files || files.length === 0) return;
                      setPhotoUploading(true);
                      const picked = Array.from(files).map((file) => ({ file, key: `picked-${pickCounter.current++}` }));
                      picked.forEach(({ file, key }) => {
                        pickedPhotos.current.set(key, null);
                        pickedPersonCheck.check(key, file);
                      });
                      try {
                        const uploadData = new FormData();
                        picked.forEach(({ file }) => uploadData.append('photos', file));
                        const res = await postWithRetry('/upload/sale-photos', uploadData, {
                          headers: { 'Content-Type': 'multipart/form-data' },
                        });
                        const urls: string[] = res.data?.urls || res.data || [];
                        const urlOf = urlsByFile(picked.length, urls, res.data?.partialErrors);
                        const takenBack = new Set<string>();
                        picked.forEach(({ key }, i) => {
                          const url = urlOf[i];
                          if (!pickedPhotos.current.has(key)) {
                            if (url) takenBack.add(url);
                          } else if (url) {
                            pickedPhotos.current.set(key, url);
                          } else {
                            pickedPhotos.current.delete(key);
                            pickedPersonCheck.forget(key);
                          }
                        });
                        const kept = urls.filter((u) => !takenBack.has(u));
                        handlePhotoUpload(kept);
                        if (urls.length === 0) showToast('Photo upload failed', 'error');
                        else if (kept.length > 0) showToast(`${kept.length} photo${kept.length !== 1 ? 's' : ''} uploaded`, 'success');
                      } catch {
                        picked.forEach(({ key }) => {
                          pickedPhotos.current.delete(key);
                          pickedPersonCheck.forget(key);
                        });
                        showToast('Photo upload failed', 'error');
                      } finally {
                        setPhotoUploading(false);
                        if (photoInputRef.current) photoInputRef.current.value = '';
                      }
                    }}
                  />
                  <PersonNotice
                    check={pickedPersonCheck}
                    onRetake={handlePickedRetake}
                    retakeLabel="Choose another"
                    className="mt-3 max-w-md"
                  />
                </div>

                {/* Core fields: compact 2-col grid */}
                <div className="px-4 py-4 space-y-3">
                  <div>
                    <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Title *</label>
                    <div className="flex gap-2 items-center">
                      <input
                        type="text"
                        value={formData.title}
                        onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                        className="flex-1 px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                        placeholder="Item title"
                        autoFocus
                       aria-label="Item title" />
                      {voiceSupported && canAccess('PRO') && (
                        <button
                          type="button"
                          onClick={handleVoiceToggle}
                          disabled={voiceLoading}
                          className={`px-3 py-1.5 rounded text-sm font-semibold transition-all ${
                            isListening
                              ? 'bg-red-600 text-white animate-pulse ring-2 ring-red-400'
                              : 'bg-warm-200 text-warm-900 dark:text-warm-100 hover:bg-warm-300'
                          } disabled:opacity-50`}
                          aria-label={isListening ? 'Stop recording' : 'Start recording'}
                        >
                          🎤
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Price</label>
                      <input
                        type="number"
                        step="0.01"
                        value={formData.price}
                        onChange={(e) => setFormData({ ...formData, price: e.target.value })}
                        className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                        placeholder="0.00"
                       aria-label="0.00" />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Category</label>
                      <select
                        value={formData.category}
                        onChange={(e) => handleCategoryChange(e.target.value)}
                        className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                      >
                        <option value="">Category</option>
                        {CATEGORIES.map((cat) => (
                          <option key={cat} value={cat}>{cat}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Condition</label>
                      <select
                        value={formData.condition}
                        onChange={(e) => handleConditionChange(e.target.value)}
                        className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                      >
                        <option value="">Condition</option>
                        {CONDITIONS.map((cond) => (
                          <option key={cond} value={cond}>{CONDITION_LABELS[cond]}</option>
                        ))}
                      </select>
                      {showRowGradePicker(formData.condition) && (
                        <select
                          value={formData.conditionGrade}
                          onChange={(e) => setFormData({ ...formData, conditionGrade: e.target.value })}
                          aria-label="Condition grade"
                          className="mt-1 w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                        >
                          <option value="">Grade (optional)</option>
                          {rowGradeOptions('', formData.conditionGrade).map((g) => (
                            <option key={g.value} value={g.value}>{g.label}</option>
                          ))}
                        </select>
                      )}
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Listing Type</label>
                      <select
                        value={formData.listingType}
                        onChange={(e) => setFormData({ ...formData, listingType: e.target.value })}
                        className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                      >
                        <option value="FIXED">Fixed Price</option>
                        <option value="AUCTION">Auction</option>
                        <option value="REVERSE_AUCTION">Reverse Auction (daily price drop)</option>
                      </select>
                    </div>
                    {orgTier === 'TEAMS' && (
                      <div>
                        <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Consignor (optional)</label>
                        {consignorsLoading ? (
                          <select
                            disabled
                            value=""
                            className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm opacity-60"
                          >
                            <option value="">Loading consignors...</option>
                          </select>
                        ) : consignorsError ? (
                          <p className="text-xs text-red-600 dark:text-red-400">
                            Could not load consignors.{' '}
                            <button
                              type="button"
                              onClick={() => refetchConsignors()}
                              className="underline font-medium hover:text-red-700 dark:hover:text-red-300"
                            >
                              Retry
                            </button>
                          </p>
                        ) : !consignorOptions || consignorOptions.length === 0 ? (
                          <p className="text-xs text-warm-600 dark:text-warm-400">
                            No consignors yet.{' '}
                            <Link href="/organizer/consignors" className="underline font-medium text-amber-700 dark:text-amber-400 hover:text-amber-800 dark:hover:text-amber-300">
                              Add a consignor
                            </Link>
                          </p>
                        ) : (
                          <select
                            value={formData.consignorId}
                            onChange={(e) => setFormData({ ...formData, consignorId: e.target.value })}
                            className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                          >
                            <option value="">Not consigned</option>
                            {consignorOptions.map((c) => (
                              <option key={c.id} value={c.id}>{c.name}</option>
                            ))}
                          </select>
                        )}
                        {belowConsignmentMinimum && (
                          <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                            Below your consignment minimum of ${(consignmentMinimumCents / 100).toFixed(2)}. You can still save.
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Conditional: Reverse Auction Fields */}
                  {formData.listingType === 'REVERSE_AUCTION' && (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg">
                      <div>
                        <label className="block text-xs font-medium text-amber-900 dark:text-amber-200 mb-1">Starting Price ($)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={formData.price}
                          onChange={(e) => setFormData({ ...formData, price: e.target.value })}
                          className="w-full px-3 py-1.5 border border-amber-300 dark:border-amber-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                          placeholder="Starting price"
                         aria-label="Starting price" />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-amber-900 dark:text-amber-200 mb-1">Daily Drop ($)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={formData.reverseDailyDrop}
                          onChange={(e) => setFormData({ ...formData, reverseDailyDrop: e.target.value })}
                          className="w-full px-3 py-1.5 border border-amber-300 dark:border-amber-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                          placeholder="Drop amount"
                         aria-label="Drop amount" />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-amber-900 dark:text-amber-200 mb-1">Lowest Price ($)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={formData.reverseFloorPrice}
                          onChange={(e) => setFormData({ ...formData, reverseFloorPrice: e.target.value })}
                          className="w-full px-3 py-1.5 border border-amber-300 dark:border-amber-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                          placeholder="Minimum price"
                         aria-label="Minimum price" />
                      </div>
                    </div>
                  )}

                  {/* Conditional: Auction Fields */}
                  {formData.listingType === 'AUCTION' && (
                    <div className="grid grid-cols-3 gap-3 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg">
                      <div>
                        <label className="block text-xs font-medium text-amber-900 dark:text-amber-200 mb-1">Starting Bid ($)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={formData.startingBid}
                          onChange={(e) => setFormData({ ...formData, startingBid: e.target.value })}
                          className="w-full px-3 py-1.5 border border-amber-300 dark:border-amber-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                          placeholder="Starting bid"
                         aria-label="Starting bid" />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-amber-900 dark:text-amber-200 mb-1">Reserve Price ($)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={formData.reservePrice}
                          onChange={(e) => setFormData({ ...formData, reservePrice: e.target.value })}
                          className="w-full px-3 py-1.5 border border-amber-300 dark:border-amber-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                          placeholder="Reserve price (optional)"
                         aria-label="Reserve price (optional)" />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-amber-900 dark:text-amber-200 mb-1">Auction End Time</label>
                        <input
                          type="datetime-local"
                          value={formData.auctionEndTime}
                          onChange={(e) => setFormData({ ...formData, auctionEndTime: e.target.value })}
                          min={sale && sale.startDate ? new Date(new Date(sale.startDate).getTime() - 86400000).toISOString().slice(0, 16) : undefined}
                          className="w-full px-3 py-1.5 border border-amber-300 dark:border-amber-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                        />
                        {!formData.auctionEndTime && sale && sale.startDate && (
                          <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">
                            Default: {new Date(new Date(sale.startDate).getTime() - 86400000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'America/Detroit' })} ET
                          </p>
                        )}
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-amber-900 dark:text-amber-200 mb-1">Lot Number</label>
                        <input
                          type="text"
                          value={formData.lotNumber}
                          onChange={(e) => setFormData({ ...formData, lotNumber: e.target.value })}
                          className="w-full px-3 py-1.5 border border-amber-300 dark:border-amber-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                          placeholder="e.g. 42 (optional)"
                          maxLength={20}
                          aria-label="Lot number"
                        />
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Description</label>
                    <textarea
                      value={formData.description}
                      onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                      rows={2}
                      className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                      placeholder="Item description (optional)"
                    />
                  </div>

                  {/* Tags */}
                  <div>
                    <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Tags</label>
                    <div className="flex gap-2 items-start">
                      <div className="flex-1">
                        {formData.tags.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 mb-1.5">
                            {formData.tags.map((tag) => (
                              <span key={tag} className="bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300 px-2 py-0.5 rounded-full text-xs flex items-center gap-1">
                                {tag}
                                <button
                                  type="button"
                                  onClick={() => setFormData({ ...formData, tags: formData.tags.filter((t) => t !== tag) })}
                                  className="text-amber-600 hover:text-amber-900 dark:text-amber-400 dark:hover:text-amber-300 font-bold"
                                  aria-label={`Remove tag ${tag}`}
                                >
                                  ✕
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                        <input
                          type="text"
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              const value = (e.target as HTMLInputElement).value.trim();
                              if (value && !formData.tags.includes(value)) {
                                setFormData({ ...formData, tags: [...formData.tags, value] });
                                (e.target as HTMLInputElement).value = '';
                              }
                            }
                          }}
                          placeholder="Add tags (press Enter)"
                          className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                         aria-label="Add tags (press Enter)" />
                      </div>
                      <VoiceTagButton
                        onExtraction={(result) => {
                          const newTags = result.tags.filter((t) => !formData.tags.includes(t));
                          if (newTags.length > 0) {
                            setFormData({ ...formData, tags: [...formData.tags, ...newTags] });
                          }
                        }}
                        className="px-2 py-1.5 rounded text-sm"
                      />
                    </div>
                  </div>
                </div>

                {/* Action bar */}
                <div className="px-4 py-3 bg-warm-50 dark:bg-gray-900 border-t border-warm-200 dark:border-gray-700 flex items-center gap-3">
                  <button
                    type="submit"
                    disabled={createMutation.isPending}
                    className="px-6 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-lg disabled:opacity-50 text-sm transition-colors"
                  >
                    {createMutation.isPending ? 'Saving...' : 'Save Item'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setFormData(emptyForm)}
                    className="px-4 py-2 text-warm-500 dark:text-warm-400 text-sm rounded hover:bg-warm-100 dark:hover:bg-gray-700 transition-colors"
                  >
                    Clear
                  </button>
                  <p className="ml-auto text-xs text-warm-400 dark:text-warm-500">Items save directly. No review needed</p>
                </div>
              </form>
            </div>
          )}

          {/* Batch Upload Tab */}
          {activeTab === 'batch' && (
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-warm-200 dark:border-gray-700 p-6 mb-8">
              <h2 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-6">Batch Upload Photos</h2>
              <SmartInventoryUpload
                saleId={saleId as string}
                onComplete={() => {
                  queryClient.invalidateQueries({ queryKey: ['items', saleId] });
                }}
              />
            </div>
          )}

          {/* Camera Tab */}
          {activeTab === 'camera' && (
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-warm-200 dark:border-gray-700 p-6 mb-8">
              <h2 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-6">
                {(items.length > 0 || rapidItems.length > 0) ? '📷 Add More Photos' : 'Capture with Camera'}
              </h2>

              <div className="space-y-5">
                {/* Open Camera button: always at top */}
                <div className="flex justify-center">
                  <button
                    onClick={() => setCameraOpen(true)}
                    className="inline-flex items-center gap-2 bg-amber-600 hover:bg-amber-700 text-white font-bold py-3 px-8 rounded-lg transition-colors text-lg"
                  >
                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2 2V9z" />
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
                    </svg>
                    Open Camera
                  </button>
                </div>

                {/* A notice that came up as the camera closed. While it is open the camera shows it itself. */}
                {!cameraOpen && (
                  <PersonNotice
                    check={cameraPersonCheck}
                    onRetake={(key) => {
                      cameraPersonCheck.retake(key);
                      handlePersonRetake(key);
                      setCameraOpen(true);
                    }}
                    className="mx-auto max-w-md"
                  />
                )}

                {/* Mode descriptions */}
                <div className="text-sm text-warm-500 dark:text-warm-400 space-y-2 border-t border-warm-100 dark:border-gray-700 pt-4">
                  <p><span className="font-semibold text-warm-700 dark:text-warm-300">Rapidfire Mode:</span> Rapidly capture multiple items. 1 Photo = 1 Item. Photos upload and analyze in the background. Tap + on the thumbnail to add more photos to that item.</p>
                  <p><span className="font-semibold text-warm-700 dark:text-warm-300">Regular Mode:</span> Take and retake up to 5 photos of a single item. Once happy, click the analyze button and the photo(s) will begin to analyze in the background. Start taking photos of the next item.</p>
                </div>

                {/* Review & Publish button when items are ready */}
                {rapidItems.some((i) => i.draftStatus === 'PENDING_REVIEW') && (
                  <button
                    onClick={() => router.push(`/organizer/add-items/${saleId}/review`)}
                    className="w-full bg-green-600 hover:bg-green-700 text-white font-bold py-3 px-4 rounded-lg transition-colors"
                  >
                    Review & Publish ({rapidItems.filter((i) => i.draftStatus === 'PENDING_REVIEW').length} ready)
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Photos that failed to upload. In the camera they are in the strip with a ⚠. */}
          {!cameraOpen && keptCount > 0 && (
            <div
              role="status"
              className="mb-8 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-4 text-sm text-red-700 dark:text-red-400"
            >
              <span>
                {keptCount === 1 ? '1 photo is' : `${keptCount} photos are`} not uploaded yet. Keep this page open until{' '}
                {keptCount === 1 ? 'it is' : 'they are'} sent.
              </span>
              <button
                type="button"
                onClick={retryKeptPhotos}
                className="min-h-[44px] px-4 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-medium transition-colors"
              >
                Try again
              </button>
            </div>
          )}

          {/* Quality overlays are now rendered inside RapidCapture via qualityOverlay prop */}

          {/* RapidCapture fullscreen overlay */}
          {cameraOpen ? (
            <RapidCapture
              onComplete={handleRapidCameraComplete}
              onCancel={() => {
                // If user closes camera while in add-mode, release the hold so auto-analysis can run
                if (addingToItemIdRef.current && !addingToItemIdRef.current.startsWith('temp-')) {
                  api.post(`/items/${addingToItemIdRef.current}/release-analysis`).catch(() => {});
                }
                setAddingToItemId(null);
                addingToItemIdRef.current = null;
                setCameraOpen(false);
              }}
              // Bug fix (2026-09-10): rapidfire mode used to pass maxPhotosPerItem
              // (Feature #75's per-ITEM tier photo cap, e.g. 5 for SIMPLE) into RapidCapture's
              // maxPhotos prop, which it checks as photos.length >= maxPhotos in the isRapidfire
              // branch. But in rapidfire mode each capture creates a NEW item (see onPhotoCapture
              // below), so `photos` there is a running total of items captured this camera
              // session, never reset until mode switch -- not "photos of one item". That mismatch
              // silently disabled (opacity 0.5, unclickable) the shutter after only
              // maxPhotosPerItem items, breaking rapidfire's whole point of shooting many items
              // in a row. Regular mode is unaffected: it gates on the separate MAX_REGULAR=5
              // constant inside RapidCapture, not this prop. Do not reintroduce a tier-based
              // value here for rapidfire.
              maxPhotos={captureMode === 'rapidfire' ? Infinity : 5}
              mode={captureMode}
              onModeChange={setCaptureMode}
              consignorLabel={scopedConsignor?.name ?? null}
              onEndConsignorSession={endConsignorSession}
              rapidItems={rapidItems}
              addingToItemId={addingToItemId}
              onAddToItem={(id) => {
                if (addingToItemId === id) {
                  // Exiting add-mode: release the auto-analysis hold so backend restarts 4.5s debounce
                  if (!id.startsWith('temp-')) {
                    api.post(`/items/${id}/release-analysis`).catch(() => {});
                  }
                  setAddingToItemId(null);
                  addingToItemIdRef.current = null;
                } else {
                  // Entering add-mode: hold auto-analysis if we already have a real ID
                  if (!id.startsWith('temp-')) {
                    api.post(`/items/${id}/hold-analysis`).catch(() => {});
                  }
                  // If still temp-, the hold will be called when real ID arrives (see processAndUploadRapidPhoto above)
                  setAddingToItemId(id);
                  addingToItemIdRef.current = id;
                }
              }}
              onThumbnailTap={(id) => {
                // BUG 4 FIX: Keep camera open, open preview modal on top
                setPreviewItemId(id);
              }}
              onNavigateToReview={() => {
                setCameraOpen(false);
                router.push(`/organizer/add-items/${saleId}/review`);
              }}
              readyCount={rapidItems.filter((i) => i.draftStatus === 'PENDING_REVIEW').length}
              onPhotoCapture={(photo) => {
                const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                // Add temp entry to carousel immediately for live preview
                setRapidItems((prev) => [
                  ...prev,
                  { id: tempId, thumbnailUrl: photo.previewUrl, draftStatus: 'DRAFT' },
                ]);
                if (!addingToItemIdRef.current) {
                  registerTempItem(tempId); // only new-item creations can later be an append target
                }
                // Start background upload pipeline (non-blocking)
                // Read from ref instead of state to avoid stale closure after auto-analysis completes
                processAndUploadRapidPhoto(photo, tempId, addingToItemIdRef.current);
              }}
              onEnhanceAll={
                ENHANCE_ALL_ENABLED
                  ? () => {
                      // BUG 6 FIX: Show placeholder since no backend endpoint exists yet
                      showToast('Enhancement coming soon', 'info');
                    }
                  : undefined
              }
              onAnalyze={captureMode === 'regular' ? handleRegularAnalyze : undefined}
              isAnalyzing={regularAnalyzing}
              // Bug fix (2026-07-03): PreviewModal renders as a full-screen overlay on
              // top of this still-live camera when a thumbnail is tapped -- tell it so it
              // can re-assert play() on the live feed once that overlay is gone (see
              // RapidCapture's isObscured prop doc for why this is needed).
              isObscured={!!previewItemId}
              qualityOverlay={
                currentQuality
                  ? {
                      key: currentQuality.captureId,
                      tier: currentQuality.tier,
                      onUsePhoto: () => answerLighting(currentQuality, 'use'),
                      onRetake: () => answerLighting(currentQuality, 'retake'),
                      onSkip: () => answerLighting(currentQuality, 'skip'),
                    }
                  : null
              }
              personCheck={cameraPersonCheck}
              cropsPhotos
              onRetakeCaptured={handlePersonRetake}
            />
          ) : null}

          {/* Items List */}
          {itemsLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : items && items.length > 0 ? (
            <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700">
              <div className="p-4 border-b border-warm-200 dark:border-gray-700 flex flex-col gap-2">
                {/* Row 1: select-all + count + Review & Publish */}
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    checked={selectedItems.size === items.length && items.length > 0}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedItems(new Set(items.map((i: any) => i.id)));
                      } else {
                        setSelectedItems(new Set());
                      }
                    }}
                    aria-label="Select all items"
                    className="rounded cursor-pointer flex-shrink-0"
                  />
                  <h2 className="font-semibold text-warm-900 dark:text-warm-100 flex-shrink-0">
                    {itemSearch.trim() ? `${filteredItems.length} of ${items.length}` : `${items.length}`} Item{items.length !== 1 ? 's' : ''}
                  </h2>
                  <Link
                    href={`/organizer/add-items/${saleId}/review`}
                    className="text-sm font-semibold text-amber-700 dark:text-amber-400 hover:text-amber-900 dark:hover:text-amber-300 hover:underline ml-auto flex-shrink-0 whitespace-nowrap"
                  >
                    Review & Publish{unpublishedCount > 0 ? ` (${unpublishedCount})` : ''}
                  </Link>
                </div>
                {/* Row 2: secondary actions */}
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    onClick={() => {
                      setEbayTierBlocked(false);
                      setEbayExportOpen(true);
                    }}
                    className={
                      tierKnown && !canAccess('PRO')
                        ? 'text-xs font-medium text-gray-600 dark:text-gray-300 hover:underline px-2 py-1 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700'
                        : 'text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline px-2 py-1 border border-blue-300 dark:border-blue-700 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20'
                    }
                  >
                    📦 Export to eBay{tierKnown && !canAccess('PRO') ? ' (PRO)' : ''}
                  </button>
                  {/* Always clickable: a known non-PRO account gets the upgrade message in the modal instead of a dead, disabled button */}
                  <button
                    onClick={() => {
                      setQuickbooksTierBlocked(false);
                      setQuickbooksExportOpen(true);
                    }}
                    className={
                      tierKnown && !canAccess('PRO')
                        ? 'text-xs font-medium text-gray-600 dark:text-gray-300 hover:underline px-2 py-1 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700'
                        : 'text-xs font-medium text-green-700 dark:text-green-400 hover:underline px-2 py-1 border border-green-300 dark:border-green-700 rounded-lg hover:bg-green-50 dark:hover:bg-green-900/20'
                    }
                  >
                    💼 Export to QuickBooks{tierKnown && !canAccess('PRO') ? ' (PRO)' : ''}
                  </button>
                  <Link
                    href={`/organizer/add-items/${saleId}/review?preview=true`}
                    className="text-xs font-medium text-warm-600 dark:text-warm-400 hover:underline px-2 py-1 border border-warm-300 dark:border-gray-600 rounded-lg hover:bg-warm-50 dark:hover:bg-gray-700"
                  >
                    👁 Buyer Preview
                  </Link>
                  <Link
                    href={`/organizer/label-composer/${saleId}`}
                    className="text-xs font-medium text-amber-700 dark:text-amber-400 hover:underline px-2 py-1 border border-amber-300 dark:border-amber-700 rounded-lg hover:bg-amber-50 dark:hover:bg-amber-900/20"
                  >
                    🏷️ Label Sheets
                  </Link>
                </div>
              </div>

              {/* Search / filter the saved-items list (handy for 100+ item sales) */}
              <div className="p-4 border-b border-warm-200 dark:border-gray-700">
                <div className="relative">
                  <input
                    type="text"
                    value={itemSearch}
                    onChange={(e) => setItemSearch(e.target.value)}
                    placeholder="Search items by name, category, or tag…"
                    aria-label="Search items by name, category, or tag"
                    className="w-full px-3 py-2 pr-9 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded focus:ring-1 focus:ring-amber-500 text-sm"
                  />
                  {itemSearch && (
                    <button
                      type="button"
                      onClick={() => setItemSearch('')}
                      aria-label="Clear search"
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-warm-400 hover:text-warm-700 dark:text-warm-500 dark:hover:text-warm-200 text-lg leading-none"
                    >
                      &times;
                    </button>
                  )}
                </div>
              </div>

              {/* Sticky Top Toolbar: positioned ABOVE table for proper sticky behavior */}
              {selectedItems.size > 0 && (
                <div className="sticky top-24 lg:top-16 z-30 before:content-[''] before:absolute before:inset-x-0 before:-top-0.5 before:h-0.5 before:bg-warm-50 dark:before:bg-gray-900 lg:before:hidden bg-amber-600 dark:bg-amber-800 text-white border-b border-amber-700 dark:border-amber-900 px-4 py-3 shadow-md space-y-2">
                  {/* Row 1: select-all + count + Hide + Show + Publish + Delete */}
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedItems.size === items.length && items.length > 0}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedItems(new Set(items.map((i: any) => i.id)));
                        } else {
                          setSelectedItems(new Set());
                        }
                      }}
                      className="rounded cursor-pointer flex-shrink-0"
                    />
                    <span className="text-sm font-semibold flex-shrink-0">
                      {selectedItems.size} selected
                    </span>
                    <button
                      onClick={() => bulkUpdateMutation.mutate({ itemIds: Array.from(selectedItems), operation: 'isActive', value: false })}
                      disabled={bulkUpdateMutation.isPending}
                      className="text-xs font-semibold bg-amber-700 dark:bg-amber-900 hover:bg-amber-800 disabled:opacity-50 px-3 py-1 rounded transition-colors"
                    >
                      Hide
                    </button>
                    <button
                      onClick={() => bulkUpdateMutation.mutate({ itemIds: Array.from(selectedItems), operation: 'isActive', value: true })}
                      disabled={bulkUpdateMutation.isPending}
                      className="text-xs font-semibold bg-amber-700 dark:bg-amber-900 hover:bg-amber-800 disabled:opacity-50 px-3 py-1 rounded transition-colors"
                    >
                      Show
                    </button>
                    <button
                      onClick={handleBulkPublishClick}
                      disabled={bulkUpdateMutation.isPending}
                      title="Publish the selected items"
                      className="text-xs font-semibold bg-white dark:bg-warm-800 text-amber-800 dark:text-amber-200 hover:bg-amber-50 dark:hover:bg-warm-700 disabled:opacity-50 px-3 py-1 rounded transition-colors"
                    >
                      Publish
                    </button>
                    <button
                      onClick={() => handleBulkOperation('delete')}
                      disabled={bulkUpdateMutation.isPending}
                      className="text-xs font-semibold bg-red-600 hover:bg-red-700 disabled:opacity-50 px-3 py-1 rounded transition-colors"
                    >
                      🗑
                    </button>
                  </div>
                  {/* Row 2: price input + set price + print kit + more actions */}
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      value={bulkPrice}
                      onChange={(e) => setBulkPrice(e.target.value)}
                      placeholder="$ Price"
                      step="0.01"
                      className="w-20 px-2 py-1 border border-amber-400 rounded text-xs focus:outline-none focus:ring-2 focus:ring-white bg-white dark:bg-warm-800 text-amber-900 dark:text-amber-200 placeholder-amber-400 dark:placeholder-amber-500"
                     aria-label="$ Price" />
                    <button
                      onClick={() => { if (bulkPrice) handleBulkOperation('price', parseFloat(bulkPrice)); }}
                      disabled={bulkUpdateMutation.isPending || !bulkPrice}
                      className="text-xs font-semibold bg-white dark:bg-warm-800 text-amber-800 dark:text-amber-200 hover:bg-amber-50 dark:hover:bg-warm-700 disabled:opacity-50 px-3 py-1 rounded transition-colors"
                    >
                      Set Price
                    </button>
                    <button
                      onClick={() => { if (saleId) window.open(`/organizer/print-kit/${saleId}`, '_blank'); }}
                      className="text-xs font-semibold bg-amber-700 dark:bg-amber-900 hover:bg-amber-800 px-3 py-1 rounded transition-colors"
                    >
                      🖨️ Labels
                    </button>
                    <BulkActionDropdown
                      onSetCategory={() => setBulkCategoryModalOpen(true)}
                      onSetStatus={() => setBulkStatusModalOpen(true)}
                      onManageTags={() => setBulkTagModalOpen(true)}
                      onManagePhotos={() => setBulkPhotoModalOpen(true)}
                      onSetPrice={() => setBulkPriceModalOpen(true)}
                      onSetConsignor={orgTier === 'TEAMS' ? () => setBulkConsignorModalOpen(true) : undefined}
                      disabled={bulkUpdateMutation.isPending}
                    />
                  </div>
                </div>
              )}

              {/* Sort controls bar */}
              {items.length > 0 && (
                <div className="px-4 py-3 bg-warm-50 dark:bg-gray-900 border-b border-warm-200 dark:border-gray-700 flex items-center gap-2">
                  {(['name', 'price', 'status', 'date'] as const).map((option) => (
                    <button
                      key={option}
                      onClick={() => {
                        if (sortBy === option) {
                          // Toggle sort order on same column
                          setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
                        } else {
                          // Switch to new column, default to desc
                          setSortBy(option);
                          setSortOrder('desc');
                        }
                      }}
                      className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                        sortBy === option
                          ? 'bg-amber-600 text-white'
                          : 'bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 border border-warm-300 dark:border-gray-700 hover:bg-warm-100 dark:hover:bg-gray-700'
                      }`}
                    >
                      {option.charAt(0).toUpperCase() + option.slice(1)}
                      {sortBy === option && (sortOrder === 'asc' ? ' ↑' : ' ↓')}
                    </button>
                  ))}
                </div>
              )}

              {/* Status filter: All / Active / Sold segmented control (Patrick feedback
                  2026-08-02: sold items requested as their own view; UX call was a status
                  filter here rather than a fourth input-method tab above, since Camera/
                  Batch/Manual/CSV Import are a different concept: how you ADD an item,
                  not the status of items already added). Composes with itemSearch. */}
              {items.length > 0 && (
                <div className="px-4 py-2 bg-warm-50 dark:bg-gray-900 border-b border-warm-200 dark:border-gray-700 flex items-center gap-2">
                  <div className="inline-flex rounded-full border border-warm-300 dark:border-gray-600 overflow-hidden">
                    {([
                      { key: 'all' as const, label: 'All', count: items.length },
                      { key: 'active' as const, label: 'Active', count: activeItemCount },
                      { key: 'sold' as const, label: 'Sold', count: soldItemCount },
                      ...(returnedItemCount > 0 || statusFilter === 'returned' ? [{ key: 'returned' as const, label: 'Returned', count: returnedItemCount }] : []),
                    ]).map((opt) => (
                      <button
                        key={opt.key}
                        onClick={() => setStatusFilter(opt.key)}
                        className={`px-3 py-1 text-xs font-medium transition-colors ${
                          statusFilter === opt.key
                            ? 'bg-amber-600 text-white'
                            : 'bg-white dark:bg-gray-800 text-warm-700 dark:text-warm-300 hover:bg-warm-100 dark:hover:bg-gray-700'
                        }`}
                      >
                        {opt.label} ({opt.count})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Crosslist-blocker summary strip (2026-10-21): counts of items that cannot go to some marketplaces; click to filter. */}
              {items.length > 0 && (crosslistCounts.weight > 0 || crosslistCounts.dimensions > 0 || crosslistCounts.pickupOnly + crosslistCounts.dontList > 0 || crosslistFilter) && (
                <div
                  data-testid="add-items-crosslist-strip"
                  className="px-4 py-2 bg-warm-50 dark:bg-gray-900 border-b border-warm-200 dark:border-gray-700 flex flex-wrap items-center gap-2 text-xs"
                >
                  <span className="font-medium text-warm-600 dark:text-warm-300">Crosslisting:</span>
                  {([
                    { key: 'weight' as const, count: crosslistCounts.weight, label: `${crosslistCounts.weight} missing weight`, title: 'Items with no package weight, or a weight that is only an estimate. Mercari needs a confirmed weight.' },
                    { key: 'dimensions' as const, count: crosslistCounts.dimensions, label: `${crosslistCounts.dimensions} missing dimensions`, title: 'Items with no length, width or height. Poshmark and Mercari use dimensions for size checks.' },
                    { key: 'notForShipping' as const, count: crosslistCounts.pickupOnly + crosslistCounts.dontList, label: `${crosslistCounts.pickupOnly + crosslistCounts.dontList} pickup-only or not for crosslisting`, title: 'Items marked local pickup only or do not list. They are not sent to Poshmark, Mercari or Vinted.' },
                  ]).filter((c) => c.count > 0 || crosslistFilter === c.key).map((c) => (
                    <button
                      key={c.key}
                      type="button"
                      title={c.title}
                      aria-pressed={crosslistFilter === c.key}
                      onClick={() => setCrosslistFilter(crosslistFilter === c.key ? null : c.key)}
                      className={`px-2.5 py-1 rounded-full border font-medium transition-colors ${
                        crosslistFilter === c.key
                          ? 'bg-amber-600 border-amber-600 text-white'
                          : 'bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100 dark:bg-amber-900/30 dark:border-amber-700 dark:text-amber-200 dark:hover:bg-amber-900/50'
                      }`}
                    >
                      {c.label}
                    </button>
                  ))}
                  {crosslistFilter && (
                    <button
                      type="button"
                      onClick={() => setCrosslistFilter(null)}
                      className="px-2 py-1 text-warm-600 underline hover:text-warm-800 dark:text-warm-300 dark:hover:text-warm-100"
                    >
                      Clear filter
                    </button>
                  )}
                </div>
              )}

              {statusFilter === 'sold' && <UnmatchedSales />}

              {/* Card-based expandable items list */}
              <div className="divide-y divide-warm-100 dark:divide-gray-700">
                {getSortedItems(filteredItems).map((item: any) => {
                  const draftStatus = computeDraftStatus(item);
                  const isExpanded = expandedItemId === item.id;
                  const editState = getItemEditState(item);
                  return (
                    <div key={item.id} className="bg-white dark:bg-gray-800">
                      {/* Collapsed row */}
                      <div
                        className={`px-4 py-3 flex items-center gap-3 cursor-pointer hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors ${selectedItems.has(item.id) ? 'bg-blue-50 dark:bg-blue-900/10' : ''}`}
                        onClick={() => {
                          setExpandedItemId(isExpanded ? null : item.id);
                          if (!isExpanded && !itemEditState[item.id]) {
                            setItemEditState((prev) => ({ ...prev, [item.id]: {
                              title: item.title || '',
                              price: item.price != null ? item.price.toString() : '',
                              category: item.category || '',
                              ...buildRowConditionState(item),
                              description: item.description || '',
                              lotNumber: item.lotNumber || '',
                              ...buildRowCommerceState(item),
                              ebayCategoryId: item.ebayCategoryId || '',
                              ebayCategoryName: item.ebayCategoryName || '',
                              packageWeightOz: item.packageWeightOz != null ? item.packageWeightOz.toString() : '',
                              packageLengthIn: item.packageLengthIn != null ? item.packageLengthIn.toString() : '',
                              packageWidthIn: item.packageWidthIn != null ? item.packageWidthIn.toString() : '',
                              packageHeightIn: item.packageHeightIn != null ? item.packageHeightIn.toString() : '',
                            }}));
                          }
                        }}
                      >
                        {/* Checkbox + expand arrow stacked vertically on left */}
                        <div className="flex-shrink-0 flex flex-col items-center gap-1">
                          <input
                            type="checkbox"
                            checked={selectedItems.has(item.id)}
                            onChange={(e) => {
                              e.stopPropagation();
                              const newSet = new Set(selectedItems);
                              if (e.target.checked) newSet.add(item.id);
                              else newSet.delete(item.id);
                              setSelectedItems(newSet);
                            }}
                            onClick={(e) => e.stopPropagation()}
                            className="rounded cursor-pointer"
                          />
                          <span className="text-warm-400 dark:text-gray-500 text-sm">{isExpanded ? '▲' : '▼'}</span>
                        </div>
                        {/* Thumbnail: links to public item page (no target="_blank" to preserve PWA back-navigation) */}
                        <a
                          href={`/items/${item.id}`}
                          onClick={(e) => e.stopPropagation()}
                          className="flex-shrink-0"
                        >
                          {item.photoUrls && item.photoUrls.length > 0 ? (
                            <img
                              src={getItemImageUrl(item.photoUrls[0]) ?? item.photoUrls[0]}
                              alt={item.title}
                              className="w-14 h-14 object-cover rounded border border-warm-200 dark:border-gray-700 hover:ring-2 hover:ring-amber-400"
                              referrerPolicy="no-referrer"
                            />
                          ) : (
                            <div className="w-14 h-14 bg-gray-200 dark:bg-gray-700 rounded border border-warm-200 dark:border-gray-700 flex items-center justify-center text-gray-400 text-xl">📷</div>
                          )}
                        </a>
                        {/* Title: plain text, no navigation link */}
                        <div className="flex-1 min-w-[6rem]">
                          <span className="font-semibold text-amber-700 dark:text-amber-400 truncate inline-block max-w-full text-sm">
                            {item.title || 'Untitled'}
                          </span>
                          <p className="text-xs text-warm-500 dark:text-warm-400 truncate">
                            {item.price != null ? `${item.status === 'SOLD' ? 'Listed at ' : ''}$${item.price}` : 'No price'} · {formatCategory(item.category) || 'Uncategorized'}
                          </p>
                          {(() => {
                            // Saved time (2026-10-04): organizer-edit stamp, falls back to the added date.
                            const savedStamp = formatSavedStamp(item.lastEditedAt, item.createdAt);
                            return savedStamp ? (
                              <p className="text-[11px] text-warm-500 dark:text-warm-400 truncate" title={savedStamp.title}>
                                {savedStamp.text}
                              </p>
                            ) : null;
                          })()}
                          {/* Failed eBay push (2026-10-04): the drafts list reports marketplacePushFailedCount per item.
                              Opens the same Edit page the row's "Full Edit" button opens, where the failure details are shown. */}
                          {showEbayFailedBadge(item) && (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); router.push(`/organizer/edit-item/${item.id}`); }}
                              aria-label={EBAY_FAILED_BADGE_ARIA_LABEL}
                              className="relative mt-1 inline-flex max-w-full items-center gap-1 rounded-full border border-red-300 bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-800 hover:bg-red-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-[''] dark:border-red-700 dark:bg-red-900/30 dark:text-red-200 dark:hover:bg-red-900/50"
                            >
                              <svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor" className="h-3 w-3 flex-shrink-0">
                                <path fillRule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z" clipRule="evenodd" />
                              </svg>
                              <span className="truncate">{EBAY_FAILED_BADGE_TEXT}</span>
                            </button>
                          )}
                          {/* Blocked eBay push that only needs more information (2026-10-12): an amber note, never a failure.
                              Driven by the newest push row, so it stays after "Got it" on the item page and clears on a later success. */}
                          {!showEbayFailedBadge(item) && needsInfoChipText(item) && (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); router.push(`/organizer/edit-item/${item.id}`); }}
                              aria-label={`${needsInfoChipText(item)}, not updated on eBay, open to fix`}
                              data-testid="add-items-needs-info-chip"
                              className="relative mt-1 inline-flex max-w-full items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 hover:bg-amber-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-[''] dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200 dark:hover:bg-amber-900/50"
                            >
                              <span className="truncate">{needsInfoChipText(item)}</span>
                            </button>
                          )}
                          {/* Crosslist blockers (2026-10-21): missing shipping data or marked not for shipping. Display only. */}
                          {item.status !== 'SOLD' && (() => {
                            const b = getCrosslistBlockers(item);
                            const badges: { text: string; title: string; tone: 'amber' | 'gray' }[] = [];
                            if (b.weight) badges.push({ text: WEIGHT_BADGE_TEXT[b.weight], title: WEIGHT_BADGE_TITLE[b.weight], tone: 'amber' });
                            if (b.noDimensions) badges.push({ text: DIMENSIONS_BADGE_TEXT, title: DIMENSIONS_BADGE_TITLE, tone: 'amber' });
                            if (b.pickupOnly) badges.push({ text: PICKUP_BADGE_TEXT, title: PICKUP_BADGE_TITLE, tone: 'gray' });
                            if (b.dontList) badges.push(item.listingType === 'KIT'
                              ? { text: ONE_OFF_KIT_BADGE_TEXT, title: ONE_OFF_KIT_BADGE_TITLE, tone: 'gray' }
                              : { text: DONT_LIST_BADGE_TEXT, title: DONT_LIST_BADGE_TITLE, tone: 'gray' });
                            if (badges.length === 0) return null;
                            return (
                              <div className="mt-1 flex flex-wrap gap-1" data-testid="add-items-crosslist-badges">
                                {badges.map((bd) => (
                                  <span
                                    key={bd.text}
                                    title={bd.title}
                                    className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                                      bd.tone === 'amber'
                                        ? 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200'
                                        : 'border-warm-300 bg-warm-100 text-warm-700 dark:border-gray-600 dark:bg-gray-700 dark:text-warm-200'
                                    }`}
                                  >
                                    {bd.text}
                                  </span>
                                ))}
                              </div>
                            );
                          })()}
                        </div>
                        {/* Status badge + delete stacked vertically */}
                        <div className="flex-shrink-0 flex flex-col items-center gap-1">
                          <div className="flex items-center gap-1">
                            <span className={`text-xs font-semibold px-2 py-0.5 rounded-full whitespace-nowrap ${
                              item.status === 'SOLD' ? 'bg-warm-700 text-white dark:bg-warm-800 dark:text-warm-100' :
                              item.status === 'RESERVED' ? 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300' :
                              draftStatus === 'PUBLISHED' ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300' :
                              draftStatus === 'PENDING_REVIEW' ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' :
                              'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
                            }`}>
                              {/* Bug fix S1163: badge previously used draftStatus alone, so SOLD/RESERVED items still showed "Live" */}
                              {item.status === 'SOLD' ? 'Sold' : item.status === 'RESERVED' ? 'Reserved' : draftStatus === 'PUBLISHED' ? (saleIsLive ? 'Live' : 'Approved') : draftStatus === 'PENDING_REVIEW' ? 'Ready' : 'Draft'}
                            </span>
                            {item.isActive === false && (
                              <span className="text-xs px-2 py-0.5 rounded-full bg-gray-200 dark:bg-gray-700 text-gray-600 dark:text-gray-300 whitespace-nowrap">
                                Hidden
                              </span>
                            )}
                          </div>
                          <ChannelStatusDots channelStatus={item.channelStatus} pausedKeys={pausedDotKeys} />
                          {canOfferReopen(item) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setReopenTarget({ id: item.id, title: item.title || 'this item', lastSoldVia: item.lastSoldVia ?? null });
                              }}
                              className="text-[11px] font-semibold text-amber-700 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200 underline underline-offset-2 whitespace-nowrap"
                            >
                              Mark available again
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteConfirmId(item.id);
                              setDeleteConfirmTitle(item.title || 'this item');
                            }}
                            disabled={deleteMutation.isPending}
                            className="text-red-400 hover:text-red-600 dark:hover:text-red-400 transition-colors disabled:opacity-50 p-0.5 leading-none"
                            aria-label="Delete item"
                          >
                            🗑️
                          </button>
                        </div>
                      </div>

                      {/* Sold list (2026-12-28): marketplace, date and price of each sale. Full width so it stays readable on a phone. */}
                      {item.soldInfo && (
                        <SoldDetails itemId={item.id} info={item.soldInfo} stockTotal={item.stockTotal} className="px-4 pb-3 sm:pl-[6.75rem]" />
                      )}

                      {/* Expanded edit panel */}
                      {isExpanded && (
                        <div className="border-t border-warm-100 dark:border-gray-700 px-4 py-4 bg-warm-50 dark:bg-gray-900 space-y-3">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Title</label>
                              <input
                                type="text"
                                value={editState.title}
                                onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, title: e.target.value } }))}
                                className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Price</label>
                              <input
                                type="number"
                                step="0.01"
                                value={editState.price}
                                onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, price: e.target.value } }))}
                                className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                                placeholder="0.00"
                               aria-label="0.00" />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">
                                In stock
                              </label>
                              <input
                                type="number"
                                min="0"
                                step="1"
                                value={editState.inStock}
                                onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, inStock: e.target.value } }))}
                                onBlur={() => {
                                  const parsed = parseInStockText(editState.inStock);
                                  setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, inStock: String(parsed) } }));
                                }}
                                className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                              />
                              <p className="mt-1 text-[11px] text-warm-500 dark:text-warm-400">Saving updates this on FindA.Sale and every connected marketplace that can take a count.</p>
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Condition</label>
                              <div className="flex gap-2">
                                <select
                                  value={editState.condition}
                                  onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, condition: e.target.value } }))}
                                  className="flex-1 min-w-0 min-h-[44px] sm:min-h-0 px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                                >
                                  <option value="">Select condition</option>
                                  {CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION_LABELS[c]}</option>)}
                                </select>
                                {!showCardCondition(item) && showRowGradePicker(editState.condition) && (
                                  <select
                                    value={editState.conditionGrade}
                                    onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, conditionGrade: e.target.value } }))}
                                    aria-label="Condition grade"
                                    className="w-36 flex-shrink-0 min-h-[44px] sm:min-h-0 px-2 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                                  >
                                    <option value="">Grade</option>
                                    {rowGradeOptions(editState.conditionGradeInitial, editState.conditionGrade).map((g) => (
                                      <option key={g.value} value={g.value}>{g.label}</option>
                                    ))}
                                  </select>
                                )}
                              </div>
                              {/* A trading card (drafts list returns `card`) uses the card scale (NM/LP/MP/HP/DMG), not A-D. */}
                              {showCardCondition(item) && (
                                <div className="mt-2">
                                  <CardConditionConfirm itemId={item.id} />
                                </div>
                              )}
                            </div>
                          </div>
                          {/* Pricing details (2026-10-08): cost basis, consignor and markdown opt-out, so these no
                              longer need a trip to Full Edit. Same labels / gating as the full item form. Each one is
                              sent on Save only when changed (see saveInlineItem). */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label htmlFor={`cost-basis-${item.id}`} className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">
                                Cost basis <span className="font-normal text-warm-400 dark:text-warm-500">(optional)</span>
                              </label>
                              <input
                                id={`cost-basis-${item.id}`}
                                type="number"
                                inputMode="decimal"
                                step="0.01"
                                min="0"
                                placeholder="0.00"
                                value={editState.costBasis}
                                onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, costBasis: e.target.value } }))}
                                className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                              />
                              <p className="mt-1 text-[11px] text-warm-500 dark:text-warm-400">What did you pay for this? Used to calculate ROI in Flip Report.</p>
                            </div>
                            {orgTier === 'TEAMS' && (
                              <div>
                                <label htmlFor={`consignor-${item.id}`} className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">
                                  Consignor <span className="font-normal text-warm-400 dark:text-warm-500">(optional)</span>
                                </label>
                                <ConsignorSearchSelect
                                  inputId={`consignor-${item.id}`}
                                  value={editState.consignorId}
                                  onChange={(id) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, consignorId: id } }))}
                                  options={consignorOptions}
                                  loading={consignorsLoading}
                                  error={consignorsError}
                                  onRetry={() => refetchConsignors()}
                                  fallbackName={item.consignor?.name ?? null}
                                />
                                {!!editState.consignorId &&
                                  editState.price !== '' &&
                                  !isNaN(parseFloat(editState.price)) &&
                                  Math.round(parseFloat(editState.price) * 100) < consignmentMinimumCents && (
                                    <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                                      Below your consignment minimum of ${(consignmentMinimumCents / 100).toFixed(2)}. You can still save.
                                    </p>
                                  )}
                              </div>
                            )}
                          </div>
                          {(orgTier || 'SIMPLE') !== 'SIMPLE' && (
                            <div>
                              <div className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  id={`exclude-markdown-${item.id}`}
                                  checked={editState.excludeFromMarkdown}
                                  onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, excludeFromMarkdown: e.target.checked } }))}
                                  className="h-4 w-4 rounded border-gray-300 accent-blue-600"
                                />
                                <label htmlFor={`exclude-markdown-${item.id}`} className="text-xs font-medium text-warm-700 dark:text-warm-300 cursor-pointer">
                                  Keep out of automatic markdowns
                                </label>
                              </div>
                              <p className="mt-1 ml-6 text-[11px] text-warm-500 dark:text-warm-400">
                                The price of this item will never be automatically reduced, even if the sale or a markdown cycle would otherwise mark it down. If it is marked down now, saving puts it back at its price before the markdown, unless you also change the price.
                              </p>
                            </div>
                          )}
                          <div>
                            <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Description</label>
                            <textarea
                              value={editState.description}
                              onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, description: e.target.value } }))}
                              rows={2}
                              className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                            />
                          </div>
                          {/* Package weight & dimensions -- 2026-08-13, moved here per Patrick:
                              needs to be immediately under Description, not buried in the eBay
                              Category accordion. Weight already existed inline; Length/Width/Height
                              are new on this page -- previously only settable via "Full Edit". */}
                          <div>
                            <p className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">Weight &amp; dimensions</p>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] font-mono uppercase text-warm-500 dark:text-warm-400 mb-1">Weight (oz)</label>
                                <input
                                  type="number"
                                  min={0}
                                  value={editState.packageWeightOz}
                                  onChange={(e) => {
                                    setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, packageWeightOz: e.target.value } }));
                                    // Organizer edited the weight field itself: record it so
                                    // handleInlineItemSave can send packageConfirmedByOrganizer.
                                    setInlineWeightTouched((prev) => new Set(prev).add(item.id));
                                  }}
                                  className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-mono uppercase text-warm-500 dark:text-warm-400 mb-1">Length (in)</label>
                                <input
                                  type="number"
                                  min={0}
                                  step="0.5"
                                  value={editState.packageLengthIn}
                                  onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, packageLengthIn: e.target.value } }))}
                                  className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-mono uppercase text-warm-500 dark:text-warm-400 mb-1">Width (in)</label>
                                <input
                                  type="number"
                                  min={0}
                                  step="0.5"
                                  value={editState.packageWidthIn}
                                  onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, packageWidthIn: e.target.value } }))}
                                  className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-mono uppercase text-warm-500 dark:text-warm-400 mb-1">Height (in)</label>
                                <input
                                  type="number"
                                  min={0}
                                  step="0.5"
                                  value={editState.packageHeightIn}
                                  onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, packageHeightIn: e.target.value } }))}
                                  className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                                />
                              </div>
                            </div>
                          </div>
                          {/* ADR-103 Phase 5 (2026-09-03): same live oversize-surcharge warning
                              edit-item already shows, surfaced here too so an organizer sees it
                              at initial listing creation, not only when they later go back to
                              edit. Silent (renders nothing) until a real weight is entered. */}
                          <ShippingNetPreview
                            itemId={item.id}
                            weightOz={editState.packageWeightOz ? parseInt(editState.packageWeightOz, 10) : undefined}
                            dims={{
                              length: editState.packageLengthIn ? parseFloat(editState.packageLengthIn) : undefined,
                              width: editState.packageWidthIn ? parseFloat(editState.packageWidthIn) : undefined,
                              height: editState.packageHeightIn ? parseFloat(editState.packageHeightIn) : undefined,
                            }}
                            itemPrice={editState.price ? parseFloat(editState.price) : undefined}
                            ebayCategoryId={editState.ebayCategoryId || null}
                            changePolicyHref={`/organizer/edit-item/${item.id}`}
                          />
                          {item.listingType === 'AUCTION' && (
                            <div>
                              <label className="block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1">
                                Lot Number
                                <span className="ml-1 font-normal text-warm-500 dark:text-warm-400">(optional. Auction catalog identifier)</span>
                              </label>
                              <input
                                type="text"
                                value={editState.lotNumber}
                                onChange={(e) => setItemEditState((prev) => ({ ...prev, [item.id]: { ...editState, lotNumber: e.target.value } }))}
                                placeholder="e.g. 42"
                                className="w-full px-3 py-1.5 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500"
                              />
                            </div>
                          )}
                          {/* Collapsed-by-default eBay Category section (Patrick's ask 2026-07-26:
                              this replaces the old always-visible internal-taxonomy Category field,
                              eBay category is what shipping-weight estimation and eBay publish actually
                              key off, and AI photo analysis already auto-suggests it during capture, so
                              it rarely needs a manual touch at this stage. UX + Customer Champion signed
                              off on collapsed-by-default rather than always-visible.
                              (2026-08-13, Patrick: weight/dimensions moved OUT of this section --
                              see the unconditional Package weight & dimensions block right under
                              Description below. This accordion now holds only the eBay category picker.) */}
                          <div className="border border-warm-200 dark:border-gray-700 rounded-lg">
                            <button
                              type="button"
                              onClick={() => setItemEbaySectionOpen((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                              className="w-full flex items-center justify-between px-3 py-2 text-xs font-medium text-warm-700 dark:text-warm-300 hover:bg-warm-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
                            >
                              <span>eBay Category{editState.ebayCategoryName ? `. ${editState.ebayCategoryName}` : ''}</span>
                              <span className="text-warm-400 dark:text-gray-500">{itemEbaySectionOpen[item.id] ? '▲' : '▼'}</span>
                            </button>
                            {itemEbaySectionOpen[item.id] && (
                              <div className="px-3 pb-3 space-y-3">
                                <EbayCategoryPicker
                                  value={editState.category}
                                  ebayCategoryName={editState.ebayCategoryName}
                                  onChange={({ leafCategoryName, leafCategoryId, l1CategoryName }) =>
                                    setItemEditState((prev) => ({ ...prev, [item.id]: {
                                      ...editState,
                                      category: l1CategoryName,
                                      ebayCategoryId: leafCategoryId,
                                      ebayCategoryName: leafCategoryName,
                                    }}))
                                  }
                                  label="Category"
                                  placeholder="Search and select an eBay category..."
                                />
                              </div>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => handleInlineItemSave(item.id)}
                              disabled={publishingItemId === item.id}
                              className="px-4 py-1.5 bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold rounded transition-colors disabled:opacity-50"
                            >
                              Save
                            </button>
                            {draftStatus === 'PUBLISHED' ? (
                              <span className="px-2 py-1.5 text-sm font-semibold text-green-700 dark:text-green-400 self-center">Published</span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handlePublishItem(item)}
                                disabled={publishingItemId !== null || bulkUpdateMutation.isPending}
                                title="Saves your changes, then publishes this item"
                                className="px-4 py-1.5 bg-green-600 hover:bg-green-700 dark:bg-green-700 dark:hover:bg-green-600 text-white text-sm font-semibold rounded transition-colors disabled:opacity-50"
                              >
                                {publishingItemId === item.id ? 'Publishing...' : 'Publish'}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setCaptureMode('rapidfire');
                                setRapidItems([{
                                  id: item.id,
                                  thumbnailUrl: item.photoUrls?.[0],
                                  draftStatus,
                                  title: item.title,
                                  photoUrls: item.photoUrls || [],
                                }]);
                                setAddingToItemId(item.id);
                                addingToItemIdRef.current = item.id;
                                setCameraOpen(true);
                              }}
                              className="px-4 py-1.5 bg-purple-100 hover:bg-purple-200 dark:bg-purple-900/30 dark:hover:bg-purple-900/50 text-purple-700 dark:text-purple-300 text-sm font-semibold rounded transition-colors"
                            >
                              ⚡ Rapidfire
                            </button>
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); setSheetItemId(item.id); }}
                              aria-haspopup="dialog"
                              className="px-4 py-1.5 border border-warm-300 dark:border-gray-600 text-warm-700 dark:text-warm-300 text-sm font-semibold rounded hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
                            >
                              All details
                            </button>
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); router.push(`/organizer/edit-item/${item.id}`); }}
                              className="px-4 py-1.5 border border-warm-300 dark:border-gray-600 text-warm-700 dark:text-warm-300 text-sm font-semibold rounded hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
                            >
                              Full Edit ↗
                            </button>
                            <button
                              type="button"
                              onClick={() => setExpandedItemId(null)}
                              className="px-4 py-1.5 text-warm-500 dark:text-warm-400 text-sm rounded hover:bg-warm-100 dark:hover:bg-gray-700 transition-colors"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
                {itemSearch.trim() && filteredItems.length === 0 && (
                  <div className="text-center py-10 px-4">
                    <p className="text-warm-600 dark:text-warm-400 mb-3">
                      No items match &ldquo;{itemSearch.trim()}&rdquo;
                    </p>
                    <button
                      type="button"
                      onClick={() => setItemSearch('')}
                      className="text-sm font-semibold text-amber-700 dark:text-amber-400 hover:text-amber-900 dark:hover:text-amber-300 hover:underline"
                    >
                      Clear search
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="text-center py-12 bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700">
              <p className="text-2xl mb-3">📷</p>
              <p className="text-warm-900 dark:text-warm-100 font-semibold text-lg mb-2">No items added yet</p>
              <p className="text-warm-600 dark:text-warm-400 mb-6">Use the Camera or Manual tab to add your first item.</p>
              <button
                onClick={() => {
                  setActiveTab('camera');
                  setFormData(emptyForm);
                }}
                className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-6 rounded-lg transition-colors"
              >
                Start with Camera
              </button>
            </div>
          )}
        </div>

        {/* #403: Bundle Creation Wizard */}
        <div className="max-w-6xl mx-auto px-4 pb-8 mt-6">
          <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700">
            <button
              onClick={() => setBundlePanelOpen((o) => !o)}
              className="w-full flex items-center justify-between px-6 py-4 text-left hover:bg-warm-50 dark:hover:bg-gray-700/50 transition-colors rounded-lg"
            >
              <div className="flex items-center gap-2">
                <span className="text-lg">🛍️</span>
                <span className="font-semibold text-warm-900 dark:text-gray-100">Bundle Pricing</span>
                {bundles.length > 0 && (
                  <span className="ml-2 text-xs bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 px-2 py-0.5 rounded-full font-medium">
                    {bundles.length} bundle{bundles.length !== 1 ? 's' : ''}
                  </span>
                )}
              </div>
              <span className="text-warm-400 dark:text-gray-500 text-sm">{bundlePanelOpen ? '▲' : '▼'}</span>
            </button>

            {bundlePanelOpen && (
              <div className="px-6 pb-6 border-t border-warm-100 dark:border-gray-700 pt-4 space-y-6">
                <p className="text-sm text-warm-600 dark:text-warm-400">Group items together and set a fixed bundle price. Shoppers can reserve the whole bundle at once.</p>

                {bundlesLoading && (
                  <div className="space-y-2">
                    <Skeleton className="h-12 w-full" />
                    <Skeleton className="h-12 w-full" />
                  </div>
                )}

                {/* Existing bundles list */}
                {bundles.length > 0 && (
                  <div className="space-y-3">
                    <h3 className="text-sm font-semibold text-warm-700 dark:text-gray-300">Active Bundles</h3>
                    {bundles.map((bundle: any) => (
                      <div key={bundle.id} className="flex items-start justify-between p-3 bg-warm-50 dark:bg-gray-700/50 rounded-lg border border-warm-200 dark:border-gray-700">
                        <div>
                          <p className="font-medium text-warm-900 dark:text-gray-100 text-sm">{bundle.title}</p>
                          <p className="text-xs text-warm-500 dark:text-gray-400 mt-0.5">
                            {bundle.items?.length ?? 0} item{bundle.items?.length !== 1 ? 's' : ''} &middot; ${Number(bundle.bundlePrice).toFixed(2)}
                          </p>
                        </div>
                        {confirmingBundleId === bundle.id ? (
                          <div className="flex items-center gap-2 ml-4 flex-shrink-0">
                            <span className="text-xs text-warm-600 dark:text-gray-400">Remove?</span>
                            <button
                              onClick={async () => {
                                try {
                                  await api.delete(`/sales/${saleId}/bundles/${bundle.id}`);
                                  refetchBundles();
                                } catch {
                                  showToast('Failed to delete bundle', 'error');
                                } finally {
                                  setConfirmingBundleId(null);
                                }
                              }}
                              className="text-xs font-semibold text-white bg-red-600 hover:bg-red-700 px-2 py-1 rounded"
                            >
                              Confirm
                            </button>
                            <button
                              onClick={() => setConfirmingBundleId(null)}
                              className="text-xs text-warm-600 dark:text-gray-400 hover:text-warm-900 dark:hover:text-gray-200 px-2 py-1"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            onClick={() => setConfirmingBundleId(bundle.id)}
                            className="text-xs text-red-500 hover:text-red-700 ml-4 flex-shrink-0"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Bundle creation form */}
                <div className="space-y-4">
                  <h3 className="text-sm font-semibold text-warm-700 dark:text-gray-300">Create New Bundle</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-warm-700 dark:text-gray-300 mb-1">Bundle Name <span className="text-red-500">*</span></label>
                      <input
                        type="text"
                        value={bundleTitle}
                        onChange={(e) => setBundleTitle(e.target.value)}
                        placeholder="e.g. Kitchen Set, Bedroom Furniture"
                        className="w-full px-3 py-2 text-sm border border-warm-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-warm-900 dark:text-gray-100 focus:ring-2 focus:ring-amber-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-warm-700 dark:text-gray-300 mb-1">
                        Bundle Price <span className="text-red-500 dark:text-red-400">*</span>
                        {bundleItemIds.size > 0 && (() => {
                          const selectedItems = (items as any[]).filter((i: any) => bundleItemIds.has(i.id));
                          const total = selectedItems.reduce((sum: number, i: any) => sum + (Number(i.price) || 0), 0);
                          return total > 0 ? <span className="ml-2 text-xs text-warm-400 dark:text-gray-500 font-normal">Individual total: ${total.toFixed(2)}</span> : null;
                        })()}
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={bundlePrice}
                        onChange={(e) => setBundlePrice(e.target.value)}
                        placeholder="0.00"
                        className="w-full px-3 py-2 text-sm border border-warm-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-warm-900 dark:text-gray-100 focus:ring-2 focus:ring-amber-500"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-warm-700 dark:text-gray-300 mb-1">Description (optional)</label>
                    <input
                      type="text"
                      value={bundleDescription}
                      onChange={(e) => setBundleDescription(e.target.value)}
                      placeholder="Brief description of what's included"
                      className="w-full px-3 py-2 text-sm border border-warm-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-warm-900 dark:text-gray-100 focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-warm-700 dark:text-gray-300 mb-2">
                      Select Items for Bundle
                      {bundleItemIds.size > 0 && <span className="ml-2 text-amber-600 dark:text-amber-400 font-medium">({bundleItemIds.size} selected)</span>}
                    </label>
                    {(items as any[]).length === 0 ? (
                      <p className="text-xs text-warm-400 dark:text-gray-500">Add items to your sale first.</p>
                    ) : (
                      <div className="max-h-48 overflow-y-auto border border-warm-200 dark:border-gray-700 rounded-lg divide-y divide-warm-100 dark:divide-gray-700">
                        {(items as any[]).map((item: any) => (
                          <label key={item.id} className="flex items-center gap-3 px-3 py-2 hover:bg-warm-50 dark:hover:bg-gray-700/50 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={bundleItemIds.has(item.id)}
                              onChange={(e) => {
                                setBundleItemIds((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(item.id);
                                  else next.delete(item.id);
                                  return next;
                                });
                              }}
                              className="rounded"
                            />
                            <span className="text-sm text-warm-800 dark:text-gray-200 flex-1 truncate">{item.title || 'Untitled'}</span>
                            {item.price != null && (
                              <span className="text-xs text-warm-500 dark:text-gray-400 flex-shrink-0">${Number(item.price).toFixed(2)}</span>
                            )}
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                  <button
                    disabled={bundleSaving || !bundleTitle.trim() || !bundlePrice}
                    onClick={async () => {
                      if (!bundleTitle.trim() || !bundlePrice) return;
                      setBundleSaving(true);
                      try {
                        await api.post(`/sales/${saleId}/bundles`, {
                          title: bundleTitle.trim(),
                          description: bundleDescription.trim() || null,
                          bundlePrice: parseFloat(bundlePrice),
                          itemIds: Array.from(bundleItemIds),
                        });
                        setBundleTitle('');
                        setBundlePrice('');
                        setBundleDescription('');
                        setBundleItemIds(new Set());
                        refetchBundles();
                      } catch {
                        showToast('Failed to create bundle', 'error');
                      } finally {
                        setBundleSaving(false);
                      }
                    }}
                    className="bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-semibold py-2 px-6 rounded-lg text-sm transition-colors"
                  >
                    {bundleSaving ? 'Saving...' : 'Add Bundle'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </main>

      {/* CSV Import Modal */}
      <CSVImportModal
        isOpen={csvModalOpen}
        saleId={saleId as string}
        onClose={() => setCsvModalOpen(false)}
        onImportComplete={() => {
          queryClient.invalidateQueries({ queryKey: ['items', saleId] });
          setCsvModalOpen(false);
        }}
      />

      {/* Preview Modal for Rapidfire Items */}
      {previewItemId && (
        <PreviewModal
          isOpen={true}
          item={rapidItems.find((i) => i.id === previewItemId) || { id: previewItemId, draftStatus: 'DRAFT' }}
          onClose={() => setPreviewItemId(null)}
          onSave={async (edits) => {
            // Guard: if item ID is still temporary (temp-*), wait for real ID
            const previewItem = rapidItems.find((i) => i.id === previewItemId);
            if (!previewItem || previewItem.id.startsWith('temp-')) {
              // Bug fix (2026-08-11): "still uploading" was misleading once the item's
              // create-item call had already failed (aiError set) -- it will NEVER finish
              // uploading in that case, so tell the organizer the real state instead.
              showToast(
                previewItem?.aiError
                  ? "This photo isn't uploaded yet. Use Try again first."
                  : 'Item is still uploading. Please wait...',
                previewItem?.aiError ? 'error' : 'warning'
              );
              throw new Error(previewItem?.aiError ? "Item couldn't be created" : 'Item not ready');
            }
            try {
              await api.put(`/items/${previewItemId}`, edits);
              setRapidItems((prev) =>
                prev.map((i) =>
                  i.id === previewItemId
                    ? { ...i, ...edits }
                    : i
                )
              );
              showToast('Item updated', 'success');
            } catch (error: any) {
              const message =
                error.response?.data?.message || 'Failed to save item';
              showToast(message, 'error');
              throw error;
            }
          }}
          onDelete={handleDeleteDraft}
          onRetake={() => setPreviewItemId(null)}
          onReanalyze={handleReanalyzeFromPreview}
          onRetryUpload={
            keptPhotos.current.has(previewItemId)
              ? () => {
                  setPreviewItemId(null);
                  retryKeptPhotos();
                }
              : undefined
          }
          reanalyzing={previewItemId ? reanalyzingIds.has(previewItemId) : false}
          reanalyzeError={previewItemId ? reanalyzeErrors.get(previewItemId) ?? null : null}
        />
      )}

      {/* Bulk Delete Confirmation Modal */}
      {bulkDeleteConfirm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6 max-w-md">
            <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-3">Delete {bulkDeleteCount} item{bulkDeleteCount !== 1 ? 's' : ''}?</h3>
            <p className="text-warm-600 dark:text-warm-400 text-sm mb-6">
              This action cannot be undone. All selected items will be permanently removed.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setBulkDeleteConfirm(false)}
                className="flex-1 px-4 py-2 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg text-warm-700 dark:text-warm-300 font-medium hover:bg-warm-50 dark:hover:bg-gray-700 dark:bg-gray-900 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  handleApplyBulkOperation();
                  setBulkDeleteConfirm(false);
                }}
                disabled={bulkUpdateMutation.isPending}
                className="flex-1 px-4 py-2 bg-red-600 text-white rounded-lg font-medium hover:bg-red-700 disabled:opacity-50 transition-colors"
              >
                {bulkUpdateMutation.isPending ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Phase 3-5: Bulk Operations Modals */}
      <BulkConfirmModal
        isOpen={bulkConfirmOpen}
        operation={bulkConfirmData?.operation || ''}
        affectedCount={selectedItems.size}
        sampleItems={items
          .filter((i: any) => selectedItems.has(i.id))
          .slice(0, 3)
          .map((i: any) => ({ id: i.id, title: i.title }))}
        onCancel={() => {
          setBulkConfirmOpen(false);
          setBulkConfirmData(null);
        }}
        onApply={handleApplyBulkOperation}
        loading={bulkUpdateMutation.isPending}
      />

      <BulkPublishConfirmModal
        isOpen={bulkPublishConfirmOpen}
        publishCount={bulkPublishIds.length}
        alreadyPublishedCount={Math.max(0, selectedItemsList.length - bulkPublishIds.length)}
        sampleTitles={(items as any[]).filter((i: any) => bulkPublishIds.includes(i.id)).slice(0, 3).map((i: any) => i.title || 'Untitled item')}
        onCancel={() => setBulkPublishConfirmOpen(false)}
        onConfirm={handleConfirmBulkPublish}
        loading={bulkUpdateMutation.isPending}
      />

      <BulkPhotoModal
        isOpen={bulkPhotoModalOpen}
        selectedCount={selectedItems.size}
        onClose={() => setBulkPhotoModalOpen(false)}
        onApply={handleBulkPhotos}
        loading={bulkUpdateMutation.isPending}
      />

      <BulkTagModal
        isOpen={bulkTagModalOpen}
        selectedCount={selectedItems.size}
        onClose={() => setBulkTagModalOpen(false)}
        onApply={handleBulkTags}
        loading={bulkUpdateMutation.isPending}
      />

      <BulkCategoryModal
        isOpen={bulkCategoryModalOpen}
        selectedCount={selectedItems.size}
        categories={items.length > 0 ? Array.from(new Set(items.map((i: any) => i.category).filter(Boolean))) : []}
        onClose={() => setBulkCategoryModalOpen(false)}
        onApply={handleBulkCategory}
        loading={bulkUpdateMutation.isPending}
      />

      <BulkConsignorModal
        isOpen={bulkConsignorModalOpen}
        selectedCount={selectedItems.size}
        consignors={consignorOptions || []}
        onClose={() => setBulkConsignorModalOpen(false)}
        onApply={handleBulkConsignor}
        loading={bulkUpdateMutation.isPending}
      />

      <BulkStatusModal
        isOpen={bulkStatusModalOpen}
        selectedCount={selectedItems.size}
        onClose={() => setBulkStatusModalOpen(false)}
        onApply={handleBulkStatus}
        loading={bulkUpdateMutation.isPending}
        offPlatformEnabled={offPlatformUsage.enabled}
        onApplyOffPlatform={handleApplyOffPlatform}
        liveChannels={liveChannels((items as any[]).filter((i: any) => selectedItems.has(i.id)))}
      />

      <BulkPriceModal
        isOpen={bulkPriceModalOpen}
        selectedCount={selectedItems.size}
        onClose={() => setBulkPriceModalOpen(false)}
        onConfirm={handleBulkPrice}
        loading={bulkUpdateMutation.isPending}
      />

      <ReopenSaleDialog
        isOpen={!!reopenTarget}
        itemId={reopenTarget?.id || ''}
        itemTitle={reopenTarget?.title}
        lastSoldVia={reopenTarget?.lastSoldVia}
        onClose={() => setReopenTarget(null)}
        onReopened={() => queryClient.invalidateQueries({ queryKey: ['items', saleId] })}
      />

      <BulkOperationErrorModal
        isOpen={bulkErrorModalOpen}
        title={bulkErrorData?.title || 'Error'}
        message={bulkErrorData?.message || ''}
        errors={bulkErrorData?.errors}
        itemCount={bulkErrorData?.itemCount}
        onClose={() => {
          setBulkErrorModalOpen(false);
          setBulkErrorData(null);
        }}
      />

      {/* Feature #244: eBay CSV Export Modal */}
      {ebayExportOpen && (ebayTierBlocked || (tierKnown && !canAccess('PRO'))) && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="ebay-export-locked-title"
            className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6 w-full max-w-md"
          >
            <h3 id="ebay-export-locked-title" className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-3">Export to eBay</h3>
            <p className="text-warm-700 dark:text-warm-300 text-sm mb-2 font-medium">
              {isLapsed ? 'Your subscription has lapsed.' : 'eBay export is a PRO feature.'}
            </p>
            <p className="text-xs text-warm-500 dark:text-warm-400 mb-6">
              {isLapsed
                ? 'Renew your plan to download eBay, QuickBooks and Amazon CSV exports again.'
                : 'Upgrade to PRO or TEAMS to download your items as an eBay CSV.'}
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setEbayExportOpen(false)}
                className="flex-1 px-4 py-2 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg text-warm-700 dark:text-warm-300 font-medium hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
              >
                Close
              </button>
              <Link
                href="/organizer/pricing"
                className="flex-1 px-4 py-2 bg-amber-600 text-white rounded-lg font-medium hover:bg-amber-700 transition-colors text-center"
              >
                See plans
              </Link>
            </div>
          </div>
        </div>
      )}
      {ebayExportOpen && !(ebayTierBlocked || (tierKnown && !canAccess('PRO'))) && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6 max-w-md">
            <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-3">Export to eBay</h3>
            <p className="text-warm-600 dark:text-warm-400 text-sm mb-4">
              Export {selectedItems.size > 0 ? selectedItems.size : items.filter((i: any) => i.status === 'AVAILABLE').length} {selectedItems.size > 0 ? 'selected' : 'available'} items as eBay CSV
            </p>

            <div className="mb-4 space-y-2">
              <label className="flex items-center gap-3 cursor-pointer">
                <input
                  type="radio"
                  name="photoMode"
                  value="watermarked"
                  checked={ebayPhotoMode === 'watermarked'}
                  onChange={() => setEbayPhotoMode('watermarked')}
                  className="w-4 h-4"
                />
                <span className="text-sm font-medium text-warm-700 dark:text-warm-300">
                  Include FindA.Sale watermark (recommended)
                </span>
              </label>
              <label className="flex items-center gap-3 cursor-pointer">
                <input
                  type="radio"
                  name="photoMode"
                  value="clean"
                  checked={ebayPhotoMode === 'clean'}
                  onChange={() => setEbayPhotoMode('clean')}
                  className="w-4 h-4"
                  disabled={!canAccess('TEAMS')}
                />
                <span className="text-sm font-medium text-warm-700 dark:text-warm-300">
                  Remove watermark
                </span>
                <span className="text-xs text-amber-600 dark:text-amber-400">
                  TEAMS only
                </span>
              </label>
            </div>

            <p className="text-xs text-warm-500 dark:text-warm-400 mb-6">
              Upload this CSV to eBay Seller Hub → Listings → Bulk Create
            </p>

            <div className="flex gap-3">
              <button
                onClick={() => setEbayExportOpen(false)}
                className="flex-1 px-4 py-2 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg text-warm-700 dark:text-warm-300 font-medium hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleEbayExport}
                disabled={ebayExporting}
                className="flex-1 px-4 py-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                {ebayExporting ? 'Generating...' : 'Download CSV'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* First-Time Add-Items Walkthrough */}
      {showWalkthrough && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden">
            {/* Header */}
            <div className="bg-amber-600 px-6 py-5">
              <div className="flex items-center gap-3 mb-1">
                <span className="text-3xl">📷</span>
                <h2 className="text-xl font-bold text-white font-serif">Welcome to Add Items</h2>
              </div>
              <p className="text-amber-100 text-sm">Your camera is your fastest tool. Here's how it works.</p>
            </div>

            {/* Body */}
            <div className="px-6 py-5 space-y-4">
              {/* Rapidfire */}
              <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-xl p-4">
                <div className="flex items-start gap-3">
                  <span className="text-2xl mt-0.5">⚡</span>
                  <div>
                    <p className="font-semibold text-warm-900 dark:text-warm-100 text-sm">Rapidfire Mode <span className="text-xs font-normal text-amber-600 dark:text-amber-400 ml-1">. Recommended</span></p>
                    <p className="text-warm-600 dark:text-warm-400 text-sm mt-1">
                      Snap, snap, snap. <strong>1 photo = 1 item.</strong> Title, category, and price are filled in automatically while you keep shooting. Tap any thumbnail to add more photos to that item.
                    </p>
                  </div>
                </div>
              </div>

              {/* Regular */}
              <div className="bg-warm-50 dark:bg-gray-700 border border-warm-200 dark:border-gray-600 rounded-xl p-4">
                <div className="flex items-start gap-3">
                  <span className="text-2xl mt-0.5">🔍</span>
                  <div>
                    <p className="font-semibold text-warm-900 dark:text-warm-100 text-sm">Regular Mode</p>
                    <p className="text-warm-600 dark:text-warm-400 text-sm mt-1">
                      Take up to 5 photos of one item, then tap <strong>Analyze</strong>. Good for items that need multiple angles before auto-analysis runs.
                    </p>
                  </div>
                </div>
              </div>

              {/* After-capture tip */}
              <div className="flex items-start gap-2 text-sm text-warm-500 dark:text-warm-400 px-1">
                <span className="text-base mt-0.5">💡</span>
                <p>After capturing, tap <strong>Review & Publish</strong> to set final prices and go live.</p>
              </div>
            </div>

            {/* CTA */}
            <div className="px-6 pb-6">
              <button
                onClick={handleWalkthroughDismiss}
                className="w-full bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white font-bold py-3.5 px-6 rounded-xl transition-colors text-base flex items-center justify-center gap-2"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
                Got it. Open Camera
              </button>
              <button
                onClick={() => {
                  if (typeof window !== 'undefined') {
                    localStorage.setItem('addItemsWalkthroughSeen', '1');
                  }
                  setShowWalkthrough(false);
                }}
                className="w-full mt-2 text-sm text-warm-400 dark:text-warm-500 hover:text-warm-600 dark:hover:text-warm-300 py-1 transition-colors"
              >
                Skip for now
              </button>
            </div>
          </div>
        </div>
      )}

      {/* QuickBooks CSV Export Modal */}
      {quickbooksExportOpen && (() => {
        const quickbooksLocked = quickbooksTierBlocked || (tierKnown && !canAccess('PRO'));
        const quickbooksCount = selectedItems.size > 0
          ? selectedItems.size
          : items.filter((i: any) => i.status === 'AVAILABLE').length;
        return (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="quickbooks-export-title"
              className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6 w-full max-w-md max-h-[90vh] overflow-y-auto"
            >
              <h3 id="quickbooks-export-title" className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-3">Export to QuickBooks</h3>

              {quickbooksLocked ? (
                <>
                  <p className="text-warm-700 dark:text-warm-300 text-sm mb-2 font-medium">
                    {isLapsed ? 'Your subscription has lapsed.' : 'QuickBooks export is a PRO feature.'}
                  </p>
                  <p className="text-xs text-warm-500 dark:text-warm-400 mb-6">
                    {isLapsed
                      ? 'Renew your plan to download QuickBooks, eBay and Amazon CSV exports again.'
                      : 'Upgrade to PRO or TEAMS to download your items as a QuickBooks CSV.'}
                  </p>
                  <div className="flex gap-3">
                    <button
                      onClick={() => setQuickbooksExportOpen(false)}
                      className="flex-1 px-4 py-2 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg text-warm-700 dark:text-warm-300 font-medium hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
                    >
                      Close
                    </button>
                    <Link
                      href="/organizer/pricing"
                      className="flex-1 px-4 py-2 bg-amber-600 text-white rounded-lg font-medium hover:bg-amber-700 transition-colors text-center"
                    >
                      See plans
                    </Link>
                  </div>
                </>
              ) : (
                <>
                  <p className="text-warm-600 dark:text-warm-400 text-sm mb-4">
                    Export {quickbooksCount} {selectedItems.size > 0 ? 'selected' : 'available'} item{quickbooksCount !== 1 ? 's' : ''} as QuickBooks CSV
                  </p>

                  <p className="text-xs text-warm-500 dark:text-warm-400 mb-6">
                    {quickbooksCount === 0
                      ? 'No available items to export yet. Add or publish items, or select items to export.'
                      : 'Download CSV to import inventory and pricing into QuickBooks.'}
                  </p>

                  <div className="flex gap-3">
                    <button
                      onClick={() => setQuickbooksExportOpen(false)}
                      className="flex-1 px-4 py-2 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg text-warm-700 dark:text-warm-300 font-medium hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={handleQuickbooksExport}
                      disabled={quickbooksExporting || quickbooksCount === 0}
                      className="flex-1 px-4 py-2 bg-green-600 text-white rounded-lg font-medium hover:bg-green-700 disabled:opacity-50 transition-colors"
                    >
                      {quickbooksExporting ? 'Generating...' : 'Download CSV'}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* Bounty Match Modal */}
      <BountyMatchModal
        isOpen={bountyMatchOpen}
        matches={bountyMatches}
        itemId={matchingItemId || ''}
        itemTitle={matchingItemTitle}
        onClose={() => setBountyMatchOpen(false)}
      />

      {/* Full item form in a slide-up sheet (opened from a row's "All details"). Stays open after Save. */}
      <ItemFormSheet
        open={sheetItemId !== null}
        itemId={sheetItemId ?? ''}
        onSaved={() => { if (sheetItemId) refreshAfterSheet(sheetItemId); }}
        onClose={() => {
          if (sheetItemId) refreshAfterSheet(sheetItemId);
          setSheetItemId(null);
        }}
      />

      <ConfirmDialog
        isOpen={deleteConfirmId !== null}
        title="Delete Item?"
        message={`Are you sure you want to delete "${deleteConfirmTitle}"? This cannot be undone.`}
        confirmLabel="Delete"
        variant="danger"
        onConfirm={() => {
          // deleteMutation.onSuccess clears deleteConfirmId; the dialog (and its title) stays until then.
          if (deleteConfirmId && !deleteMutation.isPending) deleteMutation.mutate(deleteConfirmId);
        }}
        onCancel={() => {
          setDeleteConfirmId(null);
          setDeleteConfirmTitle('');
        }}
      />
    </>
  );
};

export default AddItemsDetailPage;
