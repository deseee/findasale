/**
 * reverbConnector.ts — Reverb Marketplace connector (Universal Crosslister, Official-API
 * Tier). This is the first platform built on the generalized `MarketplaceAccount` table
 * (see claude_docs/architecture/ADR-DRAFT-universal-crosslister-buildout-2026-08-12.md,
 * "ADDENDUM 2026-08-18" section) — distinct from `MarketplaceListingJob` /
 * `MarketplacePosterAccount`, which is the CONTENT-SCRIPT tier (Facebook/Craigslist/
 * Gumtree AU Playwright posting).
 *
 * Security note: unlike `EbayConnection` (plaintext tokens, a known gap called out in its
 * own schema comment), `MarketplaceAccount.accessToken` IS run through tokenCrypto.ts's
 * `encryptToken`/`decryptToken` envelope (enc:v1:<iv>:<tag>:<ciphertext>), matching the
 * `SocialAccount`/ADR-077a precedent. This file is the sole reader/writer of that column
 * for the REVERB platform — mirrors tokenStore.ts's chokepoint pattern. `refreshToken` and
 * `tokenExpiresAt` are always null for Reverb (see correction below — not applicable to
 * this auth model).
 *
 * ============================================================================
 * CORRECTED 2026-08-18 (same session, later pass) — auth model was wrong, now fixed.
 * ============================================================================
 * The original build assumed a multi-user OAuth2 Authorization Code flow (client_id/
 * client_secret app registration, /oauth/authorize + /oauth/token). Verified LIVE via
 * browser this session, now that a real Reverb account (artifactmi@gmail.com) exists:
 * reverb.com/my/api_settings has NO OAuth app registration UI at all — only a
 * "Personal Access Tokens" section with a single "Generate New Token" button. The
 * "Register for API Access" CTA on reverb.com/page/api just links to Reverb's public doc
 * hub (reverb-api.com), not an application form. That hub's own Authentication doc states
 * plainly: "To develop an app that is used only by you or to access your own data, you can
 * generate a Personal Access Token... Reverb Personal Access Tokens do not expire."
 * (reverb-api.com/docs/authentication, fetched live 2026-08-18). There is no self-serve
 * multi-tenant OAuth path for a third party like FindA.Sale — every organizer who wants to
 * connect Reverb generates their OWN non-expiring Personal Access Token from their OWN
 * Reverb account (My Profile -> API & Integrations -> Generate New Token, scopes: public,
 * read_listings, write_listings) and pastes it into FindA.Sale, same shape as Etsy's
 * Personal Access tier already documented in this ADR. `connectReverbAccount` below now
 * takes that pasted token directly instead of an OAuth `code` — no REVERB_CLIENT_ID /
 * REVERB_CLIENT_SECRET / REVERB_OAUTH_REDIRECT_URI env vars exist or are needed.
 *
 * Everything else in this file (listing create/end, condition mapping, error parsing) is
 * unaffected by this correction and remains CODE-ONLY (see CLAUDE.md §9) until a real
 * listing is created/verified end-to-end with a real token. Two items still open, called
 * out inline below where relevant:
 *   1. Reverb's own current docs self-contradict on the listing category field name
 *      (`categories:[{uuid}]` in the create-listings curl example vs `category_uuids` in
 *      that same page's prose) — confirmed still contradictory via a live fetch 2026-08-18.
 *      See the `categories`/`category_uuids` handling in `createReverbListing` below.
 *   2. The documented 412 structured-error response shape (`{ message, errors: { field:
 *      [...] } }`) is handled in both `createReverbListing` and `endOrDeleteReverbListing`,
 *      per this feature's build spec — not independently re-verified by a fresh fetch of
 *      Reverb's Error Handling doc this session.
 */

import { prisma } from '../../lib/prisma';
import { encryptToken, decryptToken } from '../../utils/tokenCrypto';
import { normalizeCondition } from '../../utils/conditionMapping'; // U4: one condition vocabulary
import type { Item, MarketplaceAccount } from '@prisma/client';
import { usdAmount } from '../saleFacts';
import { withKitListingText } from '../itemKitListing'; // a kit's description lists its components
import { resolveReverbSubcategory, isReverbCaseItself } from './reverbCategoryResolver'; // S-REVERB-SUBCATEGORY 2026-10-05; isReverbCaseItself: S-REVERB-CASE-TOPLEVEL
import { reverbTopSlug, reverbLeafSlug } from '../../config/reverbCategoryTree';

// ── Endpoints ────────────────────────────────────────────────────────────────
// sandbox.reverb.com/api for testing (full-parity sandbox, confirmed live via
// reverb-api.com/docs/testing-on-sandbox in the research pass that produced the ADR
// addendum). Override via env for sandbox testing without a code change.
const REVERB_API_BASE = process.env.REVERB_API_BASE || 'https://api.reverb.com/api';
const REVERB_ACCEPT_VERSION = '3.0';

function reverbHeaders(accessToken: string): Record<string, string> {
  return {
    'Content-Type': 'application/hal+json',
    Accept: 'application/hal+json',
    'Accept-Version': REVERB_ACCEPT_VERSION,
    Authorization: `Bearer ${accessToken}`,
  };
}

export class ReverbApiError extends Error {
  status: number;
  fieldErrors?: Record<string, string[]>;
  constructor(status: number, message: string, fieldErrors?: Record<string, string[]>) {
    super(message);
    this.name = 'ReverbApiError';
    this.status = status;
    this.fieldErrors = fieldErrors;
  }
}

/** Parse Reverb's documented error shape ({ message, errors: {field:[...]} }); falls back to a generic message for non-JSON bodies. */
function parseReverbError(status: number, rawBody: string): { message: string; fieldErrors?: Record<string, string[]> } {
  let message = `Reverb API error: ${status}`;
  let fieldErrors: Record<string, string[]> | undefined;
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed?.message) message = parsed.message;
    if (parsed?.errors) fieldErrors = parsed.errors;
  } catch {
    // Non-JSON error body — keep the generic message; rawBody is still logged by the caller.
  }
  return { message, fieldErrors };
}

// ============================================================================
// Personal Access Token connect (see file header "CORRECTED 2026-08-18")
// ============================================================================

/**
 * Connect an organizer's Reverb account using a Personal Access Token they generated
 * themselves (Reverb My Profile -> API & Integrations -> Generate New Token, scopes:
 * public, read_listings, write_listings, plus read_orders for reverbSoldSyncCron's order poll --
 * added 2026-09-23; tokens without it still list/end fine). Validates the token against GET /shop before
 * persisting — an invalid/revoked token 401s there rather than being silently stored.
 * Tokens do not expire per Reverb's own docs, so tokenExpiresAt/refreshToken stay null.
 */
export async function connectReverbAccount(organizerId: string, personalAccessToken: string): Promise<MarketplaceAccount> {
  const trimmedToken = personalAccessToken.trim();
  if (!trimmedToken) {
    throw new Error('[Reverb] Personal Access Token is required');
  }

  let externalUserId: string | null = null;
  const shopResp = await fetch(`${REVERB_API_BASE}/shop`, { headers: reverbHeaders(trimmedToken) });
  if (!shopResp.ok) {
    const text = await shopResp.text().catch(() => '');
    const { message } = parseReverbError(shopResp.status, text);
    throw new ReverbApiError(
      shopResp.status,
      shopResp.status === 401
        ? 'Invalid or revoked Reverb Personal Access Token'
        : message || 'Could not verify Reverb Personal Access Token'
    );
  }
  const shop = (await shopResp.json()) as any;
  externalUserId = shop?.id != null ? String(shop.id) : shop?.name ?? null;

  return prisma.marketplaceAccount.upsert({
    where: { organizerId_platform: { organizerId, platform: 'REVERB' } },
    create: {
      organizerId,
      platform: 'REVERB',
      status: 'ACTIVE',
      accessToken: encryptToken(trimmedToken),
      refreshToken: null,
      tokenExpiresAt: null,
      externalUserId,
      connectedAt: new Date(),
      lastRefreshedAt: new Date(),
    },
    update: {
      status: 'ACTIVE',
      accessToken: encryptToken(trimmedToken),
      refreshToken: null,
      tokenExpiresAt: null,
      externalUserId,
      lastRefreshedAt: new Date(),
      lastErrorAt: null,
      lastErrorMessage: null,
    },
  });
}

/** Delete the organizer's Reverb connection (does not attempt to revoke the token on Reverb's side — no documented revoke endpoint was found in the pages fetched this session). */
export async function disconnectReverbAccount(organizerId: string): Promise<void> {
  await prisma.marketplaceAccount.deleteMany({ where: { organizerId, platform: 'REVERB' } });
}

export async function checkReverbConnection(organizerId: string): Promise<{
  connected: boolean;
  status?: string;
  externalUserId?: string | null;
  connectedAt?: Date;
  lastRefreshedAt?: Date;
  error?: string | null;
}> {
  const account = await prisma.marketplaceAccount.findUnique({
    where: { organizerId_platform: { organizerId, platform: 'REVERB' } },
  });
  if (!account) return { connected: false };
  return {
    connected: account.status === 'ACTIVE',
    status: account.status,
    externalUserId: account.externalUserId,
    connectedAt: account.connectedAt,
    lastRefreshedAt: account.lastRefreshedAt,
    error: account.lastErrorMessage,
  };
}

async function getActiveReverbAccount(organizerId: string): Promise<MarketplaceAccount | null> {
  return prisma.marketplaceAccount.findFirst({
    where: { organizerId, platform: 'REVERB', status: 'ACTIVE' },
  });
}

function decryptAccessToken(account: MarketplaceAccount): string {
  return decryptToken(account.accessToken);
}

// ============================================================================
// Condition mapping
// ============================================================================

// Fallback table — fetched LIVE from the "Condition" section of
// https://www.reverb-api.com/docs/create-listings on 2026-08-18 (GET /api/listing_conditions
// example response table in that doc). Real per-seller accounts may have a different subset
// enabled (B-Stock / "Mint (with inventory)" require per-seller enablement per that same
// doc) — resolveReverbConditionUuid() always prefers a live GET /api/listing_conditions call
// first and only falls back to this table if that call fails.
const REVERB_CONDITION_UUID_FALLBACK: Record<string, string> = {
  'Non functioning': 'fbf35668-96a0-4baa-bcde-ab18d6b1b329',
  Poor: '6a9dfcad-600b-46c8-9e08-ce6e5057921e',
  Fair: '98777886-76d0-44c8-865e-bb40e669e934',
  Good: 'f7a3f48c-972a-44c6-b01a-0cd27488d3f6',
  'Very Good': 'ae4d9114-1bd7-4ec5-a4ba-6653af5ac84d',
  Excellent: 'df268ad1-c462-4ba6-b6db-e007e23922ea',
  Mint: 'ac5b9c1e-dc78-466d-b0b3-7cf712967a48',
  'Mint (with inventory)': '6db7df88-293b-4017-a1c1-cdb5e599fa1a',
  'B-Stock': '9225283f-60c2-4413-ad18-1f5eba7a856f',
  'Brand New': '7c3f45de-2ae0-4c81-8400-fdb6b1d74890',
};

// FindA.Sale Item.condition ('NEW'|'USED'|'REFURBISHED'|'PARTS_OR_REPAIR'|null) -> Reverb
// condition NAME (resolved to a UUID at call time, never hardcoded past this map). These are
// product-decision defaults picked for closest semantic fit, NOT verified against real
// Reverb seller/buyer expectations — revisit once a real listing has been created and
// reviewed. USED and REFURBISHED collapse to different Reverb buckets deliberately (a
// refurbished item is presented as better-than-plain-used), but there is no exact 1:1
// mapping in either direction.
const ITEM_CONDITION_TO_REVERB_NAME: Record<string, string> = {
  NEW: 'Brand New',
  USED: 'Good',
  REFURBISHED: 'Excellent',
  PARTS_OR_REPAIR: 'Non functioning',
};
const DEFAULT_REVERB_CONDITION_NAME = 'Good';

export async function resolveReverbConditionUuid(accessToken: string, itemCondition: string | null): Promise<string> {
  // U4: read the normalized condition (legacy values and casing fold onto the four canonical conditions).
  const normalizedCondition = normalizeCondition(itemCondition).condition;
  const targetName = (normalizedCondition && ITEM_CONDITION_TO_REVERB_NAME[normalizedCondition]) || DEFAULT_REVERB_CONDITION_NAME;
  try {
    const resp = await fetch(`${REVERB_API_BASE}/listing_conditions`, { headers: reverbHeaders(accessToken) });
    if (resp.ok) {
      const data = (await resp.json()) as any;
      const list: Array<{ uuid: string; display_name?: string; name?: string }> =
        data?.listing_conditions || data?._embedded?.listing_conditions || [];
      const match = list.find(c => (c.display_name || c.name || '').toLowerCase() === targetName.toLowerCase());
      if (match?.uuid) return match.uuid;
    }
  } catch (e) {
    console.warn('[Reverb] listing_conditions live fetch failed, using fallback table', e);
  }
  return REVERB_CONDITION_UUID_FALLBACK[targetName] || REVERB_CONDITION_UUID_FALLBACK['Good'];
}

// ============================================================================
// Category mapping
// ============================================================================

// Real Reverb top-level category UUIDs -- pulled LIVE 2026-09-02 directly from Reverb's own
// production listing-edit page (reverb.com/my/selling/listings/101338060/edit?section=info,
// the Category <select> element's option values) while diagnosing the Samick guitar-amp draft
// that shipped with Brand="Unknown" and Category empty. This is the actual, current, complete
// top-level category list Reverb's own UI offers as of that date -- not reconstructed from
// docs (reverb-api.com was unreachable this session; this table supersedes any docs-derived
// guess). resolveReverbCategoryUuid() below still prefers a live GET /api/categories/flat call
// first, same fetch-live-then-fallback shape as resolveReverbConditionUuid() above, and only
// falls back to this table if that call fails or its response shape doesn't match what's
// expected -- so a subcategory-level UUID from a real live response is still preferred when
// available; this table only guarantees a top-level bucket.
const REVERB_TOP_LEVEL_CATEGORY_UUID_FALLBACK: Record<string, string> = {
  Accessories: '62835d2e-ac92-41fc-9b8d-4aba8c1c25d5',
  'Acoustic Guitars': '3ca3eb03-7eac-477d-b253-15ce603d2550',
  Amps: '09055aa7-ed49-459d-9452-aa959f288dc2',
  'Band and Orchestra': '032c74d0-b0e2-4442-877f-e1a22438a7fa',
  'Bass Guitars': '53a9c7d7-d73d-4e7f-905c-553503e50a90',
  'DJ and Lighting Gear': '58d889f7-0aa1-4689-a9d3-da16dd225e8d',
  'Drums and Percussion': 'b3cb9f8e-4cb6-4325-8215-1efcd9999daf',
  'Effects and Pedals': 'fa10f97c-dd98-4a8f-933b-8cb55eb653dd',
  'Electric Guitars': 'dfd39027-d134-4353-b9e4-57dc6be791b9',
  'Folk Instruments': 'fb60628c-be4b-4be2-9c0f-bc5d31e3996c',
  'Home Audio': '40e8bfd0-3021-43f7-b104-9d7b19af5c2b',
  'Keyboards and Synths': 'd002db05-ab63-4c79-999c-d49bbe8d7739',
  Parts: '1f99c852-9d20-4fd3-a903-91da9c805a5e',
  'Pro Audio': 'b021203f-1ed8-476c-a8fc-32d4e3b0ef9e',
};

// Ordered keyword rules -- FIRST match wins, so more specific terms (e.g. "bass guitar") must
// come before broader ones that could also match them (e.g. a bare "guitar" rule would need to
// sit after both "bass guitar" and "acoustic/electric guitar" or it would misclassify basses).
// Matched against `${item.title} ${item.tags.join(' ')}`.toLowerCase(). This only runs for
// items that already passed the Reverb-eligibility gate (item.category === 'Musical
// Instruments & Gear', see edit-item/[id].tsx / reverbMarketplaceController.ts), so the
// question here is never "is this a musical instrument" -- only "which Reverb bucket". Falls
// back to 'Accessories' (the most defensible generic bucket for gated-eligible items) rather
// than leaving category unset entirely, since an unset required field is the exact bug this
// exists to fix -- a top-level miss is still far better than the empty state Reverb showed for
// the Samick amp.
const REVERB_CATEGORY_KEYWORD_RULES: Array<{ pattern: RegExp; name: string }> = [
  // "bass amp" must be checked before the standalone "bass guitar" rule below, or an item
  // titled e.g. "Bass Guitar Amp Head" would hit "bass guitar" first and land in Bass Guitars
  // instead of Amps.
  { pattern: /\bbass amp\b/, name: 'Amps' },
  { pattern: /\bbass guitar\b/, name: 'Bass Guitars' },
  { pattern: /\b(amp|amplifier|combo amp|head|cabinet|cab)\b/, name: 'Amps' },
  { pattern: /\b(pedal|effects? (pedal|unit)|distortion|overdrive|fuzz|looper|reverb pedal|delay pedal|wah)\b/, name: 'Effects and Pedals' },
  { pattern: /\b(drum|cymbal|snare|hi-?hat|percussion|djembe|cajon)\b/, name: 'Drums and Percussion' },
  { pattern: /\b(keyboard|synth|synthesizer|midi controller|electric piano|organ)\b/, name: 'Keyboards and Synths' },
  { pattern: /\b(violin|fiddle|banjo|mandolin|ukulele|uke|harmonica|accordion|dulcimer|autoharp)\b/, name: 'Folk Instruments' },
  { pattern: /\b(trumpet|trombone|saxophone|sax|clarinet|flute|tuba|french horn|cornet|oboe|bassoon)\b/, name: 'Band and Orchestra' },
  { pattern: /\b(dj mixer|turntable|dj controller|stage light|lighting rig)\b/, name: 'DJ and Lighting Gear' },
  { pattern: /\b(microphone|mic|mixing console|audio interface|pa system|studio monitor|preamp)\b/, name: 'Pro Audio' },
  { pattern: /\b(receiver|home stereo|hi-?fi)\b/, name: 'Home Audio' },
  { pattern: /\b(pickup|bridge|tuning peg|tuner key|nut|fretboard|replacement part)\b/, name: 'Parts' },
  { pattern: /\bacoustic guitar\b/, name: 'Acoustic Guitars' },
  { pattern: /\belectric guitar\b/, name: 'Electric Guitars' },
  { pattern: /\bguitar\b/, name: 'Electric Guitars' }, // bare "guitar" with no acoustic/bass qualifier -- electric is the more common estate-sale find
];
const DEFAULT_REVERB_CATEGORY_NAME = 'Accessories';

// S-REVERB-CASE-TOPLEVEL (2026-10-05): top-level buckets whose own Reverb subtree already has case / gig-bag
// leaves the sub-category resolver targets (drums-and-percussion/.../cases-and-bags, keyboards-and-synths/
// .../keyboard-and-synth-cases). A drum or keyboard case keeps its current top-level so that leaf stays reachable.
const REVERB_TOPS_WITH_OWN_CASE_LEAVES = new Set(['Drums and Percussion', 'Keyboards and Synths']);

/**
 * Exported for tests. First keyword rule wins; 'Accessories' when none match. One exception, evaluated first:
 * when the TITLE's product is itself a case / gig bag (isReverbCaseItself: a bundled "with hard case" does not
 * count), the item is 'Accessories' instead of the instrument bucket its words would pick -- unless that bucket
 * is one of REVERB_TOPS_WITH_OWN_CASE_LEAVES. REVERB_SUBCATEGORY_DISABLED=true skips the exception (old behaviour).
 */
export function guessReverbCategoryName(item: Item): string {
  const haystack = `${item.title || ''} ${(item.tags || []).join(' ')}`.toLowerCase();
  let name = DEFAULT_REVERB_CATEGORY_NAME;
  for (const rule of REVERB_CATEGORY_KEYWORD_RULES) {
    if (rule.pattern.test(haystack)) { name = rule.name; break; }
  }
  if (process.env.REVERB_SUBCATEGORY_DISABLED !== 'true' && !REVERB_TOPS_WITH_OWN_CASE_LEAVES.has(name) && isReverbCaseItself(item.title)) {
    return DEFAULT_REVERB_CATEGORY_NAME;
  }
  return name;
}

/**
 * S-REVERB-SUBCATEGORY (2026-10-05). Returns the UUID of a Reverb SUB-category for this item, or null.
 * null means "send exactly what was sent before this existed" -- the caller falls back to the top-level
 * UUID it already matched. It is null whenever ANY of these holds: the kill switch
 * REVERB_SUBCATEGORY_DISABLED=true is set; the resolver has no confident leaf (reverbCategoryResolver.ts
 * returns null on ambiguity); the live /categories/flat list has no entry carrying that leaf's `slug`; the
 * entry's `root_slug` (or, when absent, the first segment of its `full_name`) is not the top-level
 * category already chosen; or more than one entry matches. Never throws. Never invents a UUID: the only
 * source is the live list passed in.
 */
export function pickReverbSubcategoryUuid(
  list: Array<{ uuid?: string; full_name?: string; name?: string; slug?: string; root_slug?: string }>,
  topLevelName: string,
  item: Item
): string | null {
  try {
    if (process.env.REVERB_SUBCATEGORY_DISABLED === 'true') return null;
    const sub = resolveReverbSubcategory({
      topLevelName,
      ebayCategoryId: item.ebayCategoryId,
      ebayCategoryName: item.ebayCategoryName,
      categoryBreadcrumb: item.category,
      title: item.title,
      description: item.description,
      brand: item.brand,
    });
    if (!sub) return null;
    const topSlug = reverbTopSlug(sub.slug).toLowerCase();
    const leafSlug = reverbLeafSlug(sub.slug).toLowerCase();
    const topName = topLevelName.trim().toLowerCase();
    const hits = (Array.isArray(list) ? list : []).filter(c => {
      if (!c || typeof c.uuid !== 'string' || !c.uuid || typeof c.slug !== 'string') return false;
      if (c.slug.trim().toLowerCase() !== leafSlug) return false;
      if (typeof c.root_slug === 'string' && c.root_slug) return c.root_slug.trim().toLowerCase() === topSlug;
      const firstSegment = String(c.full_name || '').split(/\s*(?:\/|>)\s*/)[0];
      return firstSegment.trim().toLowerCase() === topName;
    });
    return hits.length === 1 ? (hits[0].uuid as string) : null;
  } catch {
    return null;
  }
}

async function resolveReverbCategoryUuid(accessToken: string, item: Item): Promise<string> {
  const targetName = guessReverbCategoryName(item);
  try {
    const resp = await fetch(`${REVERB_API_BASE}/categories/flat`, { headers: reverbHeaders(accessToken) });
    if (resp.ok) {
      const data = (await resp.json()) as any;
      const list: Array<{ uuid: string; full_name?: string; name?: string }> =
        data?.categories || data?._embedded?.categories || [];
      const match = list.find(c => (c.full_name || c.name || '').toLowerCase() === targetName.toLowerCase());
      // S-REVERB-SUBCATEGORY: prefer a confidently resolved sub-category from this same live list; null -> today's top-level UUID.
      if (match?.uuid) return pickReverbSubcategoryUuid(list, targetName, item) || match.uuid;
    }
  } catch (e) {
    console.warn('[Reverb] categories/flat live fetch failed, using fallback table', e);
  }
  return REVERB_TOP_LEVEL_CATEGORY_UUID_FALLBACK[targetName] || REVERB_TOP_LEVEL_CATEGORY_UUID_FALLBACK[DEFAULT_REVERB_CATEGORY_NAME];
}

// ============================================================================
// Listing create / end-or-delete
// ============================================================================

export interface ReverbListingOptions {
  /** Default false — create as a draft. Reverb requires make+model to save a draft and will
   * attempt to guess them from the title if omitted; if the guesser fails it sets them to
   * "Unknown" and the listing cannot be published until the organizer fixes that on Reverb's
   * own site. Defaulting to draft (not auto-publish) means that gap is caught before the
   * listing goes live, not after. */
  publish?: boolean;
  /** Optional Reverb category UUID (from GET /api/categories/flat) to use INSTEAD of
   * automatic resolution. createReverbListing() now always auto-resolves a category via
   * resolveReverbCategoryUuid() (keyword match against title/tags -> REVERB_CATEGORY_KEYWORD_RULES)
   * when this is omitted -- added 2026-09-02 after the Samick guitar-amp draft shipped with an
   * empty Category because nothing ever supplied this value. Pass this explicitly only to
   * override the auto-guess (e.g. a future "confirm category" UI step). */
  reverbCategoryUuid?: string;
}

/**
 * Create a Reverb listing for a FindA.Sale item. Looks up the organizer's active REVERB
 * MarketplaceAccount, decrypts the access token, and POSTs to /api/listings.
 */
export async function createReverbListing(
  organizerId: string,
  item: Item,
  options: ReverbListingOptions = {}
): Promise<any> {
  const account = await getActiveReverbAccount(organizerId);
  if (!account) {
    throw new ReverbApiError(409, 'Connect your Reverb account first.');
  }
  // Defense-in-depth ownership check — the caller (reverbMarketplaceController.ts) must
  // already resolve `item` through an organizer-scoped query before calling this function,
  // but this re-check guards against any future caller that skips that step (OWNERSHIP /
  // TENANT-ISOLATION invariant, CLAUDE.md §9 Security-QA Gate).
  if (item.organizerId && item.organizerId !== organizerId) {
    throw new Error('[Reverb] Item does not belong to this organizer');
  }

  const accessToken = decryptAccessToken(account);
  const conditionUuid = await resolveReverbConditionUuid(accessToken, item.condition ?? null);
  // BUG FIX 2026-09-02 (Patrick live report -- Samick guitar-amp draft listing shipped with
  // Category empty on Reverb's own edit page): resolve up front, same await-before-body pattern
  // already used for conditionUuid above, so it's available for the categories/category_uuids
  // block below regardless of whether the caller passed an explicit override.
  const categoryUuid = options.reverbCategoryUuid || await resolveReverbCategoryUuid(accessToken, item);

  const body: Record<string, any> = {
    title: item.title,
    description: item.description || item.title,
    // BUG FIX 2026-09-02 (Patrick live report -- same Samick amp listing: Reverb's own edit
    // page showed Brand as the literal string "Unknown"). Root cause: this body never sent a
    // make/model field at all, and Reverb's docs (quoted in ReverbListingOptions.publish's own
    // comment above) say plainly it "will attempt to guess them from the title if omitted; if
    // the guesser fails it sets them to 'Unknown'" -- exactly what was observed live. item.brand
    // is FindA.Sale's own AI-tagged brand field (same field eBay's BrandMPN listing spec uses),
    // and item.mpn (manufacturer part/model number, e.g. "LA15R") is the closest existing field
    // to Reverb's "model" -- both undefined when not set, which keeps today's guess-from-title
    // fallback behavior for items that genuinely have neither (no regression for that case).
    make: item.brand || undefined,
    model: item.mpn || undefined,
    condition: { uuid: conditionUuid },
    price: {
      amount: (item.price ?? 0).toFixed(2),
      currency: item.currency || 'USD',
    },
    // Cloudinary URLs are stable/non-expiring public URLs — a direct fit for Reverb's
    // URL-reference-only photos field (no multipart upload path exists on Reverb).
    photos: item.photoUrls && item.photoUrls.length > 0 ? item.photoUrls : undefined,
    sku: item.sku || undefined,
    // FindA.Sale estate-sale items are 1-of-1 pieces, not restocked SKUs — has_inventory
    // false means the `inventory` field is ignored entirely (per Reverb's own Inventory
    // section: "If you are selling a unique item, you can set has_inventory=false and the
    // inventory field will be ignored").
    has_inventory: false,
    publish: options.publish === true ? 'true' : 'false',
  };

  // Reverb's own docs self-contradict on the category field name (`categories:[{uuid}]` in
  // the create-listings curl example vs `category_uuids` in that same page's "Categories"
  // section prose) — re-confirmed still contradictory via a live fetch 2026-08-18. Sending
  // BOTH spellings is a deliberate hedge against the documented ambiguity, not a guess dressed
  // up as certainty — Rails APIs following strong-params conventions (which Reverb's
  // Rails-shaped doc style strongly suggests) silently ignore unrecognized params rather than
  // reject the request, so this is safe.
  // BUG FIX 2026-09-02: this used to only fire when a caller explicitly supplied a UUID, which
  // NO caller ever did -- category was always omitted. categoryUuid is now always resolved
  // above (auto-guessed or explicit override), so this always fires.
  // TODO: once a real listing can be created against sandbox.reverb.com, verify which field
  // name Reverb actually reads and drop the other.
  body.categories = [{ uuid: categoryUuid }];
  body.category_uuids = [categoryUuid];

  const resp = await fetch(`${REVERB_API_BASE}/listings`, {
    method: 'POST',
    headers: reverbHeaders(accessToken),
    body: JSON.stringify(body),
  });
  const text = await resp.text();

  if (!resp.ok) {
    // Documented 412 structured-error shape: { message, errors: { field: [...] } }
    const { message, fieldErrors } = parseReverbError(resp.status, text);
    console.error(`[Reverb] Create listing failed for organizer ${organizerId}: ${resp.status} ${text}`);
    await prisma.marketplaceAccount
      .update({
        where: { id: account.id },
        data: { lastErrorAt: new Date(), lastErrorMessage: message.slice(0, 500) },
      })
      .catch(() => {
        /* non-fatal — don't let error-logging itself break the caller's error handling */
      });
    throw new ReverbApiError(resp.status, message, fieldErrors);
  }

  return JSON.parse(text);
}

/**
 * Update an existing Reverb listing's price. Independently verified against Reverb's own
 * live API docs (reverb-api.com/docs/updating-your-listing, fetched 2026-09-15 for this
 * dispatch): updating a listing is a `PUT` request to `https://api.reverb.com/api/listings/
 * {listing_id}` and "takes the same parameters as the create, but uses a PUT request" --
 * same base URL/headers/auth this file already uses for createReverbListing. A price-only
 * partial body is consistent with this file's own existing PUT usage:
 * endOrDeleteReverbListing below already PUTs a partial `{ inventory: 0, has_inventory:
 * true }` body to this exact same endpoint shape to end a listing, so this isn't a new
 * guess about partial-PUT support -- it's the same call pattern already proven in this
 * file. Price body shape (`{ amount, currency }`) mirrors createReverbListing's own price
 * field exactly. Never throws -- returns a result object so
 * markdownPricePropagationService.ts's pushToReverb can wrap it without its own try/catch
 * needing to guess at failure shapes.
 */
export interface ReverbPriceUpdateResult {
  ok: boolean;
  reason?: 'no-connection' | 'put-failed' | 'threw';
  detail?: string;
  /** Reverb's HTTP status on put-failed, so callers can tell a listing that is gone (404/410) from any other failure. */
  httpStatus?: number;
  /** The listing as Reverb returned it on success, when the answer held one. */
  listing?: any;
}

/** Optional extras for updateReverbListingPrice, used by upsertReverbListingForItem. */
export interface ReverbListingUpdateOptions {
  /** true: also publish the listing (a draft goes live). Omitted: its published state is left alone. */
  publish?: boolean;
  currency?: string | null;
}

export async function updateReverbListingPrice(
  organizerId: string,
  reverbListingId: string,
  newPrice: number,
  options: ReverbListingUpdateOptions = {}
): Promise<ReverbPriceUpdateResult> {
  try {
    const account = await getActiveReverbAccount(organizerId);
    if (!account) {
      return { ok: false, reason: 'no-connection' };
    }
    const accessToken = decryptAccessToken(account);

    const resp = await fetch(`${REVERB_API_BASE}/listings/${encodeURIComponent(reverbListingId)}`, {
      method: 'PUT',
      headers: reverbHeaders(accessToken),
      body: JSON.stringify({
        price: {
          amount: newPrice.toFixed(2),
          currency: options.currency || 'USD',
        },
        ...(options.publish === true ? { publish: 'true' } : {}),
      }),
    });
    const text = await resp.text();

    if (!resp.ok) {
      const { message } = parseReverbError(resp.status, text);
      console.error(`[Reverb] Update listing price failed for organizer ${organizerId}, listing ${reverbListingId}: ${resp.status} ${text}`);
      await prisma.marketplaceAccount
        .update({
          where: { id: account.id },
          data: { lastErrorAt: new Date(), lastErrorMessage: message.slice(0, 500) },
        })
        .catch(() => {
          /* non-fatal -- don't let error-logging itself break the caller's error handling */
        });
      return { ok: false, reason: 'put-failed', detail: message, httpStatus: resp.status };
    }

    let listing: any;
    try {
      listing = JSON.parse(text)?.listing;
    } catch {
      /* the update went through; the answer's body is only a convenience */
    }
    return { ok: true, listing };
  } catch (err) {
    return { ok: false, reason: 'threw', detail: (err as Error).message };
  }
}

// ============================================================================
// Upsert (create-or-update) -- the entry point for pushing an item
// ============================================================================

export interface ReverbUpsertResult {
  action: 'created' | 'updated';
  listingId: string | null;
  listing?: any;
  message?: string;
}

const reverbItemLocks = new Map<string, Promise<unknown>>();

/** Pushes of the same item queue behind each other in this process (same as withDiscogsItemLock). */
async function withReverbItemLock<T>(itemId: string, fn: () => Promise<T>): Promise<T> {
  const previous = reverbItemLocks.get(itemId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  reverbItemLocks.set(itemId, tail);
  try {
    return await run;
  } finally {
    // Only clear if nothing queued behind us.
    if (reverbItemLocks.get(itemId) === tail) reverbItemLocks.delete(itemId);
  }
}

/**
 * Put an item on Reverb. Mirrors upsertDiscogsListingForItem: every caller (manual push, auto-fanout) goes through this
 * instead of calling createReverbListing directly.
 *   - Serialized per item, and the item is re-read inside the lock, so a second click sees the id the first one stored.
 *   - Item already has a reverbListingId: update that listing (price, and publish when asked). Never creates.
 *   - Reverb says that listing is gone (404/410): clear the stale id, then create a new listing.
 *   - Any other update failure: throws ReverbApiError. Never falls through to a create.
 *   - No reverbListingId: create, then store reverbListingId/reverbListedAt.
 */
export async function upsertReverbListingForItem(
  organizerId: string,
  itemId: string,
  options: ReverbListingOptions = {}
): Promise<ReverbUpsertResult> {
  return withReverbItemLock(itemId, async () => {
    const item = await prisma.item.findUnique({ where: { id: itemId } });
    if (!item) {
      throw new Error('[Reverb] Item not found');
    }
    if (item.organizerId && item.organizerId !== organizerId) {
      throw new Error('[Reverb] Item does not belong to this organizer');
    }
    if (item.status !== 'AVAILABLE') {
      throw new ReverbApiError(409, 'Only an available item can be listed on Reverb.');
    }

    if (item.reverbListingId) {
      const result = await updateReverbListingPrice(organizerId, item.reverbListingId, item.price ?? 0, {
        publish: options.publish,
        currency: item.currency,
      });
      if (result.ok) {
        return {
          action: 'updated',
          listingId: item.reverbListingId,
          listing: { ...(result.listing ?? {}), id: result.listing?.id ?? item.reverbListingId },
        };
      }
      if (result.reason === 'no-connection') {
        throw new ReverbApiError(409, 'Connect your Reverb account first.');
      }
      if (!isReverbListingGoneStatus(result.httpStatus)) {
        const status = result.httpStatus && result.httpStatus >= 400 ? result.httpStatus : 502;
        throw new ReverbApiError(status, (result.reason === 'put-failed' && result.detail) || 'Could not update the Reverb listing');
      }
      console.warn(`[Reverb] Listing ${item.reverbListingId} for item ${itemId} returned ${result.httpStatus}, re-listing`);
      await prisma.item.update({ where: { id: itemId }, data: { reverbListingId: null, reverbListedAt: null } });
    }

    // Reverb wraps the new listing: { message, listing: { id, ... }, errors, warnings } (live-verified 2026-09-14).
    const response = await createReverbListing(organizerId, await withKitListingText(item), options);
    const listing = response?.listing;
    const listingId = listing?.id != null ? String(listing.id) : null;
    if (listingId) {
      await prisma.item
        .update({ where: { id: itemId }, data: { reverbListingId: listingId, reverbListedAt: new Date() } })
        .catch((err) => {
          // Non-fatal: the listing already exists on Reverb at this point.
          console.error(`[Reverb] Failed to persist reverbListingId ${listingId} for item ${itemId} after a successful create:`, err);
        });
    }
    return { action: 'created', listingId, listing, message: response?.message };
  });
}

/**
 * End or delete a Reverb listing, depending on whether it's still a draft or already
 * published. Tries a hard DELETE first (only works for drafts — Reverb: "Listings that have
 * already been published can't be deleted", confirmed live 2026-08-18 via
 * reverb-api.com/docs/deleting-a-draft-listing-1). If that's rejected, falls back to zeroing
 * inventory, which Reverb's own docs state ends the listing regardless of has_inventory
 * ("If you specify inventory=0 for any item, regardless of whether it supports inventory,
 * this will end the listing" — Create Listings doc, Inventory section) — this is the exact
 * path named in this feature's build spec. An alternative documented endpoint, PUT
 * /api/my/listings/{id}/state/end with body { reason: "not_sold" }, does the same thing more
 * semantically explicitly; not used here to keep to the single spec'd path, but worth
 * revisiting once a real listing exists to test end-to-end.
 */
export async function endOrDeleteReverbListing(
  organizerId: string,
  reverbListingId: string
): Promise<{ action: 'deleted' | 'ended' }> {
  const account = await getActiveReverbAccount(organizerId);
  if (!account) {
    throw new ReverbApiError(409, 'Connect your Reverb account first.');
  }
  const accessToken = decryptAccessToken(account);

  const delResp = await fetch(`${REVERB_API_BASE}/listings/${encodeURIComponent(reverbListingId)}`, {
    method: 'DELETE',
    headers: reverbHeaders(accessToken),
  });
  if (delResp.ok) {
    return { action: 'deleted' };
  }

  const zeroResp = await fetch(`${REVERB_API_BASE}/listings/${encodeURIComponent(reverbListingId)}`, {
    method: 'PUT',
    headers: reverbHeaders(accessToken),
    body: JSON.stringify({ inventory: 0, has_inventory: true }),
  });
  const zeroText = await zeroResp.text();
  if (!zeroResp.ok) {
    const { message, fieldErrors } = parseReverbError(zeroResp.status, zeroText);
    console.error(`[Reverb] End listing failed for organizer ${organizerId}, listing ${reverbListingId}: ${zeroResp.status} ${zeroText}`);
    throw new ReverbApiError(zeroResp.status, message, fieldErrors);
  }
  return { action: 'ended' };
}

export type ReverbWithdrawOutcome = 'withdrawn' | 'gone' | 'skipped' | 'failed';

/** Reverb statuses meaning the listing no longer exists there (deleted / removed) -- nothing left to end. */
export function isReverbListingGoneStatus(status: unknown): boolean {
  return status === 404 || status === 410;
}

/**
 * Withdraw an item's Reverb listing when it goes SOLD via a non-Reverb channel (FindA.Sale POS /
 * Stripe / cash / eBay / Discogs / Shopify / off-platform ...). Added 2026-09-23 -- mirrors
 * withdrawDiscogsListingIfExists (discogsListingConnector.ts): re-queries the item, self-guards on
 * reverbListingId actually being set (no-op if this item was never pushed to Reverb, which makes a
 * repeat call idempotent), resolves the owning organizer's ACTIVE Reverb token via
 * endOrDeleteReverbListing, and NEVER throws into the sale path. On a successful end/delete it
 * clears Item.reverbListingId/reverbListedAt, the same clear-on-delete behavior as the manual
 * organizer-triggered end in reverbMarketplaceController.ts. A sale that happened ON Reverb must
 * NOT call this (reverbSoldSyncCron passes skipWithdraw ['REVERB'] to commitFacebookNativeSale).
 *
 * Returns what happened (callers on the sale path ignore it; reverbSoldSyncCron's stale-listing
 * sweep counts it): 'withdrawn' ended/deleted on Reverb and cleared; 'gone' Reverb answered 404/410
 * (listing already removed there), so reverbListingId is cleared anyway -- without that clear the
 * sweep would retry a dead id forever; 'skipped' nothing to do (no listing id / no organizer);
 * 'failed' any other error, reverbListingId kept so a later run can retry.
 */
export async function withdrawReverbListingIfExists(itemId: string): Promise<ReverbWithdrawOutcome> {
  try {
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      select: {
        reverbListingId: true,
        organizerId: true,
        sale: { select: { organizerId: true } },
      },
    });

    if (!item || !item.reverbListingId) {
      // Never pushed to Reverb (or already withdrawn) -- nothing to do.
      return 'skipped';
    }

    const organizerId = item.organizerId ?? item.sale?.organizerId ?? null;
    if (!organizerId) {
      console.warn(`[Reverb] Could not resolve organizerId for item ${itemId} -- skipping withdraw`);
      return 'skipped';
    }

    let outcome: ReverbWithdrawOutcome;
    try {
      const result = await endOrDeleteReverbListing(organizerId, item.reverbListingId);
      console.log(`[Reverb] withdraw-on-SOLD: listing ${item.reverbListingId} ${result.action} for item ${itemId}`);
      outcome = 'withdrawn';
    } catch (endErr: any) {
      // Already gone on Reverb (endOrDeleteReverbListing throws ReverbApiError with the PUT's status
      // when both the DELETE and the inventory-0 PUT fail): clear the stale id instead of keeping it.
      if (!(endErr instanceof ReverbApiError) || !isReverbListingGoneStatus(endErr.status)) throw endErr;
      console.log(`[Reverb] withdraw-on-SOLD: listing ${item.reverbListingId} already gone on Reverb (${endErr.status}) -- clearing it for item ${itemId}`);
      outcome = 'gone';
    }

    await prisma.item
      .update({
        where: { id: itemId },
        data: { reverbListingId: null, reverbListedAt: null },
      })
      .catch((e) => {
        console.error(`[Reverb] Failed to clear reverbListingId after withdraw-on-SOLD for item ${itemId}:`, e);
      });
    return outcome;
  } catch (error: any) {
    // Log but don't throw -- fire-and-forget, same posture as withdrawDiscogsListingIfExists.
    console.error(`[Reverb] withdraw-on-SOLD failed for item ${itemId}:`, error?.message);
    return 'failed';
  }
}

// ============================================================================
// Seller orders (reverbSoldSyncCron, 2026-09-23)
// ============================================================================

export interface ReverbSellerOrder {
  orderNumber: string;
  status: string;
  /** Reverb listing id the order is for (product_id; falls back to the _links.listing href). */
  listingId: string;
  /** What the item sold for (without shipping), in US dollars, when Reverb gives it for a one-unit order. */
  price?: number;
  /** When the order was placed. */
  createdAt?: string;
}

/** Pure: normalize one raw order from GET /api/my/orders/selling/all. */
export function normalizeReverbOrder(o: any): ReverbSellerOrder {
  let listingId = o?.product_id != null ? String(o.product_id) : '';
  if (!listingId) {
    const href: string = o?._links?.listing?.href ?? '';
    const m = /\/listings\/(\d+)/.exec(href);
    if (m) listingId = m[1];
  }
  const price = (o?.quantity ?? 1) === 1 ? usdAmount(o?.amount_product?.amount, o?.amount_product?.currency) : null;
  return {
    orderNumber: String(o?.order_number ?? o?.id ?? ''),
    status: String(o?.status ?? ''),
    listingId,
    ...(price !== null ? { price } : {}),
    ...(typeof o?.created_at === 'string' ? { createdAt: o.created_at } : {}),
  };
}

/**
 * Recent seller orders for an organizer (read-only GET). Shape per reverb-api.com/docs/retrieve-orders
 * (fetched 2026-09-23, NOT yet confirmed against a live response): GET /api/my/orders/selling/all
 * with updated_start_date (ISO8601), per_page, page -> { total, current_page, total_pages, orders:
 * [{ order_number, status, product_id, _links: { listing: { href } } ... }] }. The token needs the
 * read_orders scope. Returns null when the organizer has no ACTIVE Reverb connection.
 */
export async function fetchRecentReverbSellerOrders(
  organizerId: string,
  since: Date,
  opts: { perPage?: number; maxPages?: number } = {},
): Promise<ReverbSellerOrder[] | null> {
  const account = await getActiveReverbAccount(organizerId);
  if (!account) return null;
  const accessToken = decryptAccessToken(account);
  const perPage = Math.max(1, Math.min(50, opts.perPage ?? 50));
  const maxPages = Math.max(1, opts.maxPages ?? 4);

  const out: ReverbSellerOrder[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const qs = new URLSearchParams({
      updated_start_date: since.toISOString(),
      per_page: String(perPage),
      page: String(page),
    });
    const resp = await fetch(`${REVERB_API_BASE}/my/orders/selling/all?${qs.toString()}`, {
      headers: reverbHeaders(accessToken),
    });
    const text = await resp.text();
    if (!resp.ok) {
      const { message } = parseReverbError(resp.status, text);
      throw new ReverbApiError(resp.status, message);
    }
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ReverbApiError(502, 'Could not parse Reverb orders');
    }
    const orders: any[] = Array.isArray(body?.orders) ? body.orders : [];
    for (const o of orders) out.push(normalizeReverbOrder(o));
    const totalPages = Number(body?.total_pages ?? 1);
    if (!orders.length || !Number.isFinite(totalPages) || page >= totalPages) break;
  }
  return out;
}
