/**
 * Label Sheet Composer — batch QR pricetag generation for Avery 5160
 *
 * Endpoints:
 *   GET  /api/organizers/:saleId/cheatsheet         → preset prices
 *   GET  /api/organizers/:saleId/items-for-labels    → paginated priced-item search
 *                                                      (?style=card lists items that have an ItemCard)
 *   POST /api/organizers/:saleId/label-batch         → create batch, assign tagIds
 *   GET  /api/organizers/batches/:batchId/print      → PDF with QR labels
 *
 * ADR-134 section 6 (batch B6): adds labelStyle 'card' and fixes four defects:
 *   1. item lookup is scoped to the authorized sale (no cross-sale item ids)
 *   2. item prices are read from the database, never taken from the request body
 *   3. a batch can only be printed by the user who created it
 *   4. every interpolated string in the label HTML is escaped
 */

import { Response } from 'express';
import crypto from 'crypto';
import QRCode from 'qrcode';
import { buildItemQrUrl, QR_SOURCE_ITEM_LABEL } from '../utils/qrUrl';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import { CHEATSHEET_PRICES } from '../constants/cheatsheet';
import { ensureCurrentTermsId, tagTermsRef } from '../services/consignorTermsService';
import {
  CardLabelSource,
  buildCardLabelText,
  escapeHtml,
  formatLabelPrice,
  renderCardLabelTextHtml,
} from '../services/cardLabelText';
import {
  ConsignorTagError,
  consignorTagErrorBody,
  isConsignorTagError,
  isConsignorTagsEnabled,
  isTagSigningConfigured,
  signTag,
  buildConsignorTagQrUrl,
  MIN_TAG_PRICE_CENTS,
  MAX_TAG_PRICE_CENTS,
} from '../services/consignorTagService';
import { formatSaleDate, isOneDaySale, DatedSale } from '../utils/saleTimeZone';

// ---------------------------------------------------------------------------
// Avery 5160 constants (all in points, 72 DPI)
// ---------------------------------------------------------------------------
const COLS = 3;
const ROWS = 10;
const LABELS_PER_PAGE = COLS * ROWS; // 30
const CELL_W = 189;      // 2.625"
const CELL_H = 72;       // 1.0"
const H_GAP = 9;         // 0.125" gutter between columns
const LEFT_MARGIN = 13.5; // 3/16"
const TOP_MARGIN = 36;    // 0.5"

// QR code standard sizes for label printing (Avery 5160)
const QR_SIZE_LABEL = 600;    // Source PNG resolution for label QR (was 48px -- too few raw pixels per module for a real phone-camera scan of a small printed label; physical print size is unchanged, fixed by the 0.67in CSS box below)

// ---------------------------------------------------------------------------
// In-memory batch store (ephemeral — v1 has no DB persistence for batches)
// ---------------------------------------------------------------------------
interface TagRecord {
  tagId: string;
  price: number | null; // item tags: Item.price read from the database (null prints PRICE?); preset/blank tags: validated number
  itemId?: string;
  position: number;
  room?: string | null; // per-item room tag (Item.roomTag); null when item has none or for preset/blank tags
  name?: string | null; // per-item title (Item.title); shown after the price
  blank?: boolean; // leading skip-slot for partially-used Avery sheets (no QR / no price rendered)
  card?: CardLabelSource | null; // set only for labelStyle 'card' tags whose item has an ItemCard; read from the database
  perThousand?: boolean; // ADR-136: the item is a bulk lot, so its price is per 1,000 cards and the label says so
  // Consignor price tags (2026-10-06): set ONLY on preset and leftover-fill tags of a batch that was created with a
  // consignorId. Never on item tags or blank slots. printLabelBatch signs a QR with c/n/s for tags that carry it.
  consignorId?: string;
  // Set with consignorId: marks the consignor's terms of today, so the sale is paid at the terms the goods came in under.
  termsRef?: string;
}

type LabelStyle = 'standard' | 'card';

/** ADR-136: a bulk lot's label price is per 1,000 cards. Leaves a missing-price marker alone. */
function withPerThousand<T extends { price: string; priceMissing: boolean }>(text: T, perThousand: boolean | undefined): T {
  return perThousand && !text.priceMissing ? { ...text, price: `${text.price} /1000` } : text;
}

// Largest price accepted for a preset (non-item) label.
const MAX_PRESET_PRICE = 100000;

interface StoredBatch {
  batchId: string;
  saleId: string;
  saleTitle: string;
  saleDates: string; // e.g. "4/17–19"
  tags: TagRecord[];
  createdAt: number;
  organizerUserId: string; // creator; printLabelBatch only serves the batch to this user
  labelStyle: LabelStyle;
}

const batchStore = new Map<string, StoredBatch>();

/** Drops batches older than 2 hours, every 15 minutes. Called by index.ts, never on import. */
export function startLabelBatchSweep(): void {
  const timer = setInterval(() => {
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [id, batch] of batchStore) {
      if (batch.createdAt < cutoff) batchStore.delete(id);
    }
  }, 15 * 60 * 1000);
  // Do not keep the process alive just for the sweep.
  timer.unref();
}

/** A finite, non-negative price within range, rounded to cents; null when invalid. */
function parsePresetPrice(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > MAX_PRESET_PRICE) return null;
  return Math.round(n * 100) / 100;
}

function generateId(length = 10): string {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
}

/** "12/18–20", "12/30–1/2" across months, or "12/18" for one day, on the calendar at the sale. */
function formatDateRange(sale: DatedSale): string {
  const start = formatSaleDate(sale, 'startDate', { month: 'numeric', day: 'numeric' });
  if (isOneDaySale(sale)) return start;
  const end = formatSaleDate(sale, 'endDate', { month: 'numeric', day: 'numeric' });
  const [endMonth, endDay] = end.split('/');
  return `${start}–${start.startsWith(`${endMonth}/`) ? endDay : end}`;
}

// ---------------------------------------------------------------------------
// Auth helper — reusable across all endpoints
// ---------------------------------------------------------------------------
type AuthResult =
  | { ok: false; error: string; status: number }
  | { ok: true; sale: NonNullable<Awaited<ReturnType<typeof prisma.sale.findUnique>>> & { organizer: { timezone: string | null } } };

async function authorizeOrganizerForSale(req: AuthRequest, saleId: string): Promise<AuthResult> {
  const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
  if (!req.user || !hasOrganizerRole) return { ok: false, error: 'Organizer access required.', status: 403 };

  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    include: { organizer: { select: { userId: true, timezone: true } } },
  });
  if (!sale) return { ok: false, error: 'Sale not found.', status: 404 };
  if (sale.organizer.userId !== req.user.id) return { ok: false, error: 'Not your sale.', status: 403 };

  return { ok: true, sale };
}

// ---------------------------------------------------------------------------
// GET /api/organizers/:saleId/cheatsheet
// ---------------------------------------------------------------------------
export const getCheatsheet = async (req: AuthRequest, res: Response) => {
  try {
    const auth = await authorizeOrganizerForSale(req, req.params.saleId);
    if (!auth.ok) return res.status(auth.status).json({ message: auth.error });

    // Consignor price tags (2026-10-06): the composer shows its consignor picker only when this is true (and the
    // organizer is on TEAMS). Server-side flag AND a configured signing secret, so the picker never appears for a
    // feature that would answer 503.
    const consignorTagsEnabled = isConsignorTagsEnabled() && isTagSigningConfigured();
    return res.json({ prices: CHEATSHEET_PRICES, consignorTagsEnabled });
  } catch (error) {
    console.error('getCheatsheet error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/organizers/:saleId/items-for-labels
// ---------------------------------------------------------------------------
export const getItemsForLabels = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    const auth = await authorizeOrganizerForSale(req, saleId);
    if (!auth.ok) return res.status(auth.status).json({ message: auth.error });

    const q = (req.query.q as string || '').trim();
    const category = req.query.category as string | undefined;
    const cardStyle = req.query.style === 'card';
    const minPrice = req.query.minPrice ? parseFloat(req.query.minPrice as string) : undefined;
    const maxPrice = req.query.maxPrice ? parseFloat(req.query.maxPrice as string) : undefined;
    const cursor = req.query.cursor as string | undefined;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 50);

    // Build where clause for Prisma
    const titleFilter = q ? { contains: q, mode: 'insensitive' as const } : undefined;
    const categoryFilter = category ? { contains: category, mode: 'insensitive' as const } : undefined;
    const priceFilter: Record<string, number | null> = { not: null };
    if (minPrice !== undefined) priceFilter.gte = minPrice;
    if (maxPrice !== undefined) priceFilter.lte = maxPrice;

    // Card style lists items that have an ItemCard, including items with no price yet (their label
    // prints PRICE? and the picker shows a warning). Every other style keeps the priced-only filter.
    const items = await prisma.item.findMany({
      where: {
        saleId,
        ...(cardStyle ? { card: { isNot: null } } : { price: priceFilter }),
        status: 'AVAILABLE',
        isActive: true,
        ...(titleFilter ? { title: titleFilter } : {}),
        ...(categoryFilter ? { category: categoryFilter } : {}),
      },
      select: {
        id: true,
        sku: true,
        title: true,
        price: true,
        category: true,
        roomTag: true,
        stockTotal: true,
        stockSold: true,
        bulkLot: { select: { id: true } }, // ADR-136: a bulk lot defaults to one label, not one per card
        card: {
          select: {
            cardName: true,
            setCode: true,
            collectorNumber: true,
            finish: true,
            conditionCode: true,
            grader: true,
            grade: true,
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });

    const hasMore = items.length > limit;
    const results = hasMore ? items.slice(0, limit) : items;
    const nextCursor = hasMore ? results[results.length - 1].id : null;

    // Does this sale have any item with a card record? Drives the card option in the style picker.
    const firstCardItem = await prisma.item.findFirst({
      where: { saleId, card: { isNot: null } },
      select: { id: true },
    });

    return res.json({
      items: results.map((item) => ({
        id: item.id,
        code: item.sku || item.id.slice(-6).toUpperCase(),
        name: item.title,
        price: item.price ?? (cardStyle ? null : 0),
        priceMissing: item.price == null,
        category: item.category,
        room: item.roomTag ?? null,
        needsTag: true, // v1: always true — tag tracking is a follow-up
        // Server-built label lines for the picker and the preview, so the browser never formats card text.
        labelText: item.card ? buildCardLabelText(item.card, item.price, item.title) : null,
        // One label per remaining copy (stockTotal - stockSold), at least 1; the per-row cap of 300 applies.
        // A bulk lot (ADR-136) holds thousands of cards but is ONE shelf label, so it defaults to 1.
        defaultQty: (item as { bulkLot?: unknown }).bulkLot ? 1 : Math.max(1, Math.min((item.stockTotal ?? 1) - (item.stockSold ?? 0), 300)),
      })),
      nextCursor,
      saleHasCards: firstCardItem !== null,
    });
  } catch (error) {
    console.error('getItemsForLabels error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};

// ---------------------------------------------------------------------------
// POST /api/organizers/:saleId/label-batch
// ---------------------------------------------------------------------------
export const createLabelBatch = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    const auth = await authorizeOrganizerForSale(req, saleId);
    if (!auth.ok) return res.status(auth.status).json({ message: auth.error });

    const body = (req.body ?? {}) as {
      items?: unknown;
      leftoverFill?: unknown;
      startPosition?: unknown;
      labelStyle?: unknown;
      consignorId?: unknown;
    };

    if (!body.items || !Array.isArray(body.items) || body.items.length === 0) {
      return res.status(400).json({ message: 'Batch must contain at least one item.' });
    }
    if (body.labelStyle != null && body.labelStyle !== 'standard' && body.labelStyle !== 'card') {
      return res.status(400).json({ message: 'Unknown label style.' });
    }
    const labelStyle: LabelStyle = body.labelStyle === 'card' ? 'card' : 'standard';

    // Consignor price tags (2026-10-06): optional consignorId applies to every price-only label of the batch.
    // Checked in the order TEAMS tier (403), feature configured (503), consignor in the SALE OWNER's workspace (404).
    // The owner is auth.sale.organizerId, not req.user, so a team member composing for the owner resolves correctly.
    let consignorId: string | null = null;
    let termsRef: string | null = null;
    if (body.consignorId != null && body.consignorId !== '') {
      if (typeof body.consignorId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.consignorId)) {
        return res.status(400).json({ message: 'Invalid consignor.', code: 'CONSIGNOR_INVALID' });
      }
      const owner = await prisma.organizer.findUnique({
        where: { id: auth.sale.organizerId },
        select: { id: true, subscriptionTier: true },
      });
      if (!owner || owner.subscriptionTier !== 'TEAMS') {
        return res.status(403).json({ message: 'Consignor price labels need a TEAMS subscription.', code: 'TEAMS_REQUIRED' });
      }
      if (!isConsignorTagsEnabled() || !isTagSigningConfigured()) {
        return res.status(503).json({ message: 'Consignor price labels are not available yet.', code: 'TAG_SIGNING_NOT_CONFIGURED' });
      }
      const workspace = await prisma.organizerWorkspace.findFirst({ where: { ownerId: owner.id }, select: { id: true } });
      const consignor = workspace
        ? await prisma.consignor.findFirst({
            where: { id: body.consignorId, workspaceId: workspace.id },
            select: { id: true, archivedAt: true },
          })
        : null;
      if (!consignor) {
        return res.status(404).json({ message: 'Consignor not found.', code: 'CONSIGNOR_NOT_FOUND' });
      }
      if (consignor.archivedAt) {
        return res.status(409).json({ message: 'This consignor is archived. Unarchive them to print price labels for them.', code: 'CONSIGNOR_ARCHIVED' });
      }
      consignorId = consignor.id;
      termsRef = tagTermsRef(await ensureCurrentTermsId(prisma, consignor.id));
    }

    // Validate every row. Item rows carry an item id and a count; the price is NEVER read from
    // the request for them (it comes from the database below). Preset rows carry a price because
    // they have no database row, so it is validated instead.
    interface ParsedRow { qty: number; itemId?: string; presetPrice?: number }
    const rows: ParsedRow[] = [];
    for (const raw of body.items as unknown[]) {
      const row = (raw && typeof raw === 'object' ? raw : {}) as {
        price?: unknown;
        qty?: unknown;
        source?: { kind?: unknown; itemId?: unknown };
      };
      const source = row.source;
      if (!source || typeof source !== 'object') {
        return res.status(400).json({ message: 'Each label row needs a source.' });
      }
      const qtyNum = Number(row.qty);
      const qty = Number.isFinite(qtyNum) ? Math.max(1, Math.min(Math.floor(qtyNum), 300)) : 1; // cap at 300 per row
      if (source.kind === 'item') {
        if (typeof source.itemId !== 'string' || source.itemId.length === 0) {
          return res.status(400).json({ message: 'Item rows need an item id.' });
        }
        rows.push({ qty, itemId: source.itemId });
      } else {
        const presetPrice = parsePresetPrice(row.price);
        if (presetPrice === null) {
          return res.status(400).json({ message: 'Invalid label price.' });
        }
        rows.push({ qty, presetPrice });
      }
    }

    let leftoverFill: number | null = null;
    if (body.leftoverFill != null) {
      const parsed = parsePresetPrice(body.leftoverFill);
      if (parsed === null) return res.status(400).json({ message: 'Invalid fill price.' });
      leftoverFill = parsed > 0 ? parsed : null;
    }

    // A signed consignor tag is a real sale line, so its price must be at least one cent (a free tag has no meaning).
    if (consignorId) {
      const bad = rows.some(
        (r) => !r.itemId && (r.presetPrice === undefined || Math.round(r.presetPrice * 100) < MIN_TAG_PRICE_CENTS || Math.round(r.presetPrice * 100) > MAX_TAG_PRICE_CENTS)
      );
      if (bad) return res.status(400).json({ message: 'Consignor price labels need a price above $0.00.', code: 'TAG_INVALID' });
    }

    const batchId = generateId(12);
    const tags: TagRecord[] = [];
    let position = 0;

    // Partial-sheet support: pad the first sheet with leading blank slots so the
    // first real label lands at `startPosition` (1 = top-left / normal, no offset).
    const startSlot = Math.max(1, Math.min(Math.floor(Number(body.startPosition)) || 1, LABELS_PER_PAGE));
    for (let i = 0; i < startSlot - 1; i++) {
      tags.push({
        tagId: generateId(10),
        price: 0,
        position: position++,
        blank: true,
      });
    }

    // Authoritative item lookup, scoped to the sale the caller was just authorized for. An item id
    // from another sale or another organizer is not found here, so the whole batch is rejected
    // instead of printing that item's title, price or QR code. Price, title, room and the card
    // record all come from this query, never from the request body.
    const referencedItemIds = Array.from(new Set(rows.filter((r) => r.itemId).map((r) => r.itemId as string)));
    const itemMap = new Map<
      string,
      {
        title: string;
        price: number | null;
        roomTag: string | null;
        card: CardLabelSource | null;
        perThousand: boolean;
      }
    >();
    if (referencedItemIds.length > 0) {
      const itemRows = await prisma.item.findMany({
        where: { id: { in: referencedItemIds }, saleId },
        select: {
          id: true,
          title: true,
          price: true,
          roomTag: true,
          bulkLot: { select: { id: true } }, // ADR-136: label prints "per 1,000"
          card: {
            select: {
              cardName: true,
              setCode: true,
              collectorNumber: true,
              finish: true,
              conditionCode: true,
              grader: true,
              grade: true,
            },
          },
        },
      });
      for (const row of itemRows) {
        itemMap.set(row.id, {
          title: row.title,
          price: row.price ?? null,
          roomTag: row.roomTag ?? null,
          card: row.card ?? null,
          perThousand: !!(row as { bulkLot?: unknown }).bulkLot,
        });
      }
      if (itemMap.size !== referencedItemIds.length) {
        return res.status(404).json({ message: 'One or more items were not found in this sale.', code: 'ITEM_NOT_IN_SALE' });
      }
    }

    const priceMissingItemIds = new Set<string>();
    let cardLabelCount = 0;
    for (const row of rows) {
      if (row.itemId) {
        const dbItem = itemMap.get(row.itemId);
        if (!dbItem) continue; // unreachable: missing ids were rejected above
        const card = labelStyle === 'card' ? dbItem.card : null;
        if (dbItem.price === null) priceMissingItemIds.add(row.itemId);
        for (let i = 0; i < row.qty; i++) {
          tags.push({
            tagId: generateId(10),
            price: dbItem.price,
            itemId: row.itemId,
            position: position++,
            room: dbItem.roomTag,
            name: dbItem.title,
            card: card ? { ...card, cardName: card.cardName ?? dbItem.title } : null,
            ...(dbItem.perThousand ? { perThousand: true } : {}),
          });
          if (card) cardLabelCount++;
        }
      } else {
        for (let i = 0; i < row.qty; i++) {
          tags.push({
            tagId: generateId(10),
            price: row.presetPrice as number,
            position: position++,
            ...(consignorId && termsRef ? { consignorId, termsRef } : {}),
          });
        }
      }
    }

    // Apply leftover fill if specified
    if (leftoverFill !== null && leftoverFill > 0) {
      const remainder = LABELS_PER_PAGE - (tags.length % LABELS_PER_PAGE);
      if (remainder > 0 && remainder < LABELS_PER_PAGE) {
        for (let i = 0; i < remainder; i++) {
          tags.push({
            tagId: generateId(10),
            price: leftoverFill,
            position: position++,
            ...(consignorId && termsRef ? { consignorId, termsRef } : {}),
          });
        }
      }
    }

    const sale = auth.sale;
    const saleDates = formatDateRange(sale);

    batchStore.set(batchId, {
      batchId,
      saleId,
      saleTitle: sale.title,
      saleDates,
      tags,
      createdAt: Date.now(),
      organizerUserId: (req.user as { id: string }).id,
      labelStyle,
    });

    return res.json({
      batchId,
      tags,
      totalLabels: tags.length,
      totalPages: Math.ceil(tags.length / LABELS_PER_PAGE),
      labelStyle,
      cardLabelCount,
      priceMissingItemIds: Array.from(priceMissingItemIds),
    });
  } catch (error) {
    console.error('createLabelBatch error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/organizers/batches/:batchId/print
// ---------------------------------------------------------------------------
// --- Warm shared Puppeteer browser ---------------------------------------------
// Launching Chromium per request causes the first/cold print to time out. Keep one
// browser warm and reuse it (open a fresh page per request); relaunch if it dies.
let sharedBrowser: any = null;
let browserLaunching: Promise<any> | null = null;

async function getLabelBrowser(): Promise<any> {
  if (sharedBrowser && sharedBrowser.isConnected && sharedBrowser.isConnected()) return sharedBrowser;
  if (browserLaunching) return browserLaunching;
  browserLaunching = (async () => {
    try {
      const puppeteer = await import('puppeteer');
      const b = await puppeteer.default.launch({
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });
      b.on('disconnected', () => { if (sharedBrowser === b) sharedBrowser = null; });
      sharedBrowser = b;
      return b;
    } finally {
      browserLaunching = null; // also after a failed launch, or every later print would get that same failure
    }
  })();
  return browserLaunching;
}

/**
 * Warm the browser so the first label print doesn't pay the cold-launch cost. Called by index.ts once the server
 * listens, never when this file is imported: a test that only imports a route would start a real Chrome, whose first
 * messages arrive after that test file is over and fail whichever test runs next.
 */
export async function warmLabelBrowser(): Promise<void> {
  try {
    await getLabelBrowser();
  } catch (e) {
    console.warn('[labels] browser warm-up failed (will retry on demand):', (e as Error)?.message);
  }
}

export const printLabelBatch = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const { batchId } = req.params;
    const batch = batchStore.get(batchId);
    // Same 404 for "no such batch" and "someone else's batch" so a batch id cannot be probed.
    if (!batch || batch.organizerUserId !== req.user.id) {
      return res.status(404).json({ message: 'Batch not found or expired. Please regenerate.' });
    }

    const FRONTEND_URL = process.env.FRONTEND_URL || 'https://finda.sale';

    // A batch created with a consignor must not print unsigned-looking stickers if the feature was switched off since.
    if (batch.tags.some((t) => t.consignorId) && (!isConsignorTagsEnabled() || !isTagSigningConfigured())) {
      throw new ConsignorTagError('Consignor price labels are not available right now.', 503, 'TAG_SIGNING_NOT_CONFIGURED');
    }

    // Generate all QR codes upfront as data URLs
    const qrDataUrls: string[] = [];
    for (const tag of batch.tags) {
      if (tag.blank) {
        qrDataUrls.push(''); // leading skip-slot — no QR, keeps index aligned with tags
        continue;
      }
      // Direct-resolve URL: item-specific tags link straight to the item page;
      // price-only/misc tags link to POS quick-add (mirrors printKitController.ts
      // patterns). The old `/t/${tagId}` short-link had no resolver route and no
      // DB persistence (batchStore is in-memory, wiped on every restart/deploy) --
      // removed in favor of these permanent, always-resolvable URLs.
      // Consignor price tags (2026-10-06): a price-only tag that carries a consignorId gets c/n/s appended. The
      // signature is computed HERE, at print time, over saleId + consignorId + price in cents + the tagId as nonce
      // (the secret never rides in the in-memory batch). The tagId is unique per label, so each sticker can be
      // sold once per payment reference (see mintTagItemInTx).
      let qrUrl: string;
      if (tag.itemId) {
        qrUrl = buildItemQrUrl(FRONTEND_URL, tag.itemId, QR_SOURCE_ITEM_LABEL);
      } else if (tag.consignorId) {
        const priceCents = Math.round((tag.price ?? 0) * 100);
        const nonce = tag.termsRef ? `${tag.tagId}-${tag.termsRef}` : tag.tagId; // read back by termsIdForTag
        const sig = signTag({ saleId: batch.saleId, consignorId: tag.consignorId, priceCents, nonce });
        qrUrl = buildConsignorTagQrUrl({
          frontendUrl: FRONTEND_URL,
          saleId: batch.saleId,
          consignorId: tag.consignorId,
          priceCents,
          nonce,
          sig,
        });
      } else {
        qrUrl = `${FRONTEND_URL}/pos/${batch.saleId}?action=add-misc&price=${(tag.price ?? 0).toFixed(2)}`;
      }
      const qrDataUrl = await QRCode.toDataURL(qrUrl, {
        type: 'image/png',
        width: QR_SIZE_LABEL,
        errorCorrectionLevel: 'M', // explicit; the stamped utm_source makes the URL longer than a bare /items/:id
        margin: 4, // QR-spec minimum quiet zone (was 1 -- well below spec, a documented cause of scan failures once printed next to other label content)
        color: { dark: '#000000', light: '#ffffff' },
      });
      qrDataUrls.push(qrDataUrl);
    }

    // Build HTML for all pages
    let htmlContent = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    @page { size: letter; margin: 0; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Helvetica, Arial, sans-serif; }
    .sheet {
      width: 8.5in;
      height: 11in;
      padding: 0.5in 0.1875in 0in 0.1875in;
      display: grid;
      grid-template-columns: repeat(3, 2.625in);
      grid-template-rows: repeat(10, 1in);
      column-gap: 0.125in;
      row-gap: 0;
      page-break-after: always;
    }
    .label {
      position: relative;
      width: 2.625in;
      height: 1in;
      overflow: hidden;
      padding: 0.07in 0.07in 0.06in 0.07in;
      display: flex;
      flex-direction: row;
      align-items: stretch;
    }
    .label-qr {
      width: 0.67in;
      height: 0.67in;
      flex-shrink: 0;
      align-self: center;
    }
    .label-qr img {
      width: 100%;
      height: 100%;
      display: block;
      image-rendering: pixelated;
      image-rendering: crisp-edges;
    }
    .label-text {
      flex: 1;
      padding-left: 0.08in;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      overflow: hidden;
    }
    .label-sale { font-size: 6pt; color: #000; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .label-price { font-size: 16pt; font-weight: bold; color: #000; line-height: 1; }
    .label-name { font-size: 8pt; color: #000; line-height: 1.12; margin-top: 1px; width: 100%; white-space: normal; overflow-wrap: anywhere; word-break: break-word; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; max-height: 2.3em; }
    .label-footer { display: flex; justify-content: space-between; align-items: flex-end; }
    .label-brand { font-size: 5pt; color: #000; }
    .label-room { font-size: 5pt; color: #000; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 1in; text-align: right; }
    .label-date-corner { position: absolute; top: 0.05in; right: 0.06in; font-size: 5pt; color: #000; }
    .card-text { justify-content: space-between; }
    .card-price { font-size: 16pt; font-weight: bold; color: #000; line-height: 1; white-space: nowrap; overflow: hidden; }
    .card-name { font-size: 7.5pt; font-weight: bold; color: #000; line-height: 1.1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .card-set { font-size: 6.5pt; color: #000; line-height: 1.1; white-space: pre; overflow: hidden; text-overflow: ellipsis; min-height: 1.1em; }
    .card-cond { font-size: 7pt; font-weight: bold; color: #000; line-height: 1.1; white-space: nowrap; overflow: hidden; min-height: 1.1em; }
  </style>
</head>
<body>`;

    const totalPages = Math.ceil(batch.tags.length / LABELS_PER_PAGE);

    for (let page = 0; page < totalPages; page++) {
      htmlContent += '<div class="sheet">';

      const pageStart = page * LABELS_PER_PAGE;
      const pageEnd = Math.min(pageStart + LABELS_PER_PAGE, batch.tags.length);

      for (let i = pageStart; i < pageEnd; i++) {
        const tag = batch.tags[i];
        const qrDataUrl = qrDataUrls[i];

        if (tag.blank) {
          htmlContent += '<div class="label"></div>';
          continue;
        }

        // Card label: text comes from the ItemCard row and Item.price read at batch creation.
        // Items without a card record inside a card-style batch fall through to the standard label.
        if (tag.card) {
          htmlContent += `
          <div class="label">
            <div class="label-qr">
              <img src="${qrDataUrl}" alt="QR">
            </div>
            ${renderCardLabelTextHtml(withPerThousand(buildCardLabelText(tag.card, tag.price, tag.name), tag.perThousand))}
          </div>`;
          continue;
        }

        // Every interpolated string is escaped: sale titles, item names and room tags are user input.
        htmlContent += `
          <div class="label">
            <div class="label-date-corner">${escapeHtml(batch.saleDates)}</div>
            <div class="label-qr">
              <img src="${qrDataUrl}" alt="QR">
            </div>
            <div class="label-text">
              <div class="label-sale">${escapeHtml(batch.saleTitle)}</div>
              <div class="label-price">${escapeHtml(formatLabelPrice(tag.price))}${tag.perThousand ? ' <span style="font-size:8pt;font-weight:normal">per 1,000</span>' : ''}</div>
              <div class="label-name">${escapeHtml(tag.name ?? '')}</div>
              <div class="label-footer">
                <div class="label-brand">finda.sale</div>
                <div class="label-room">${escapeHtml(tag.room ?? '')}</div>
              </div>
            </div>
          </div>`;
      }

      htmlContent += '</div>';
    }

    htmlContent += '</body></html>';

    // Render to PDF using the warm shared browser (fast after boot). All images are
    // inline data URLs, so 'load' resolves quickly. Retry once with a fresh browser if
    // the shared instance is stale/crashed.
    const renderPdf = async () => {
      const browser = await getLabelBrowser();
      const page = await browser.newPage();
      try {
        await page.setContent(htmlContent, { waitUntil: 'load' });
        return await page.pdf({
          format: 'Letter',
          printBackground: true,
          margin: { top: '0', right: '0', bottom: '0', left: '0' },
        });
      } finally {
        await page.close().catch(() => {});
      }
    };

    let pdfBuffer;
    try {
      pdfBuffer = await renderPdf();
    } catch (firstErr) {
      console.warn('[labels] render failed, relaunching browser and retrying:', (firstErr as Error)?.message);
      try { if (sharedBrowser) await sharedBrowser.close(); } catch {}
      sharedBrowser = null;
      browserLaunching = null;
      pdfBuffer = await renderPdf();
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="labels-${batchId}.pdf"`);
    res.end(pdfBuffer);
  } catch (error) {
    if (isConsignorTagError(error)) {
      if (!res.headersSent) return res.status(error.status).json(consignorTagErrorBody(error));
      return;
    }
    console.error('printLabelBatch error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Server error generating PDF.' });
    }
  }
};
