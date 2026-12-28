import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { marketplaceLotRefusal } from '../services/bulkLot/bulkLotExportFilter';
import { safeErrorForLog } from '../utils/logMask';
import {
  pushItemToShopify,
  disconnectShopify,
  getShopifyStatus,
  encryptShopifyToken,
  ShopifyError,
} from '../services/shopifyService';

/**
 * Feature: Shopify Cross-Listing
 * Controller for Shopify connection and listing management
 */

/** Status and message only (never the error object). ShopifyError messages are written for the organizer; all else gets the fallback. */
function respondShopifyError(res: Response, where: string, error: unknown, fallbackMessage: string) {
  console.error(`[Shopify] ${where} error: ${safeErrorForLog(error)}`);
  if (error instanceof ShopifyError) return res.status(error.httpStatus).json({ error: error.message, message: error.message });
  return res.status(500).json({ error: fallbackMessage });
}

/** Items being pushed right now in this process: a second click is refused instead of making a second product. */
const pushesInFlight = new Set<string>();

/**
 * Connect Shopify account
 * POST /api/shopify/connect
 */
export async function connectShopify(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { accessToken, shopDomain } = req.body;

    if (!accessToken || !shopDomain || typeof accessToken !== 'string' || typeof shopDomain !== 'string') {
      return res.status(400).json({ message: 'accessToken and shopDomain required' });
    }

    // Validate shop domain format
    if (!shopDomain.match(/^[a-z0-9-]+\.myshopify\.com$/i)) {
      return res.status(400).json({ message: 'Invalid Shopify shop domain format' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    // Check TEAMS tier
    if (organizer.subscriptionTier !== 'TEAMS') {
      return res.status(403).json({ message: 'Shopify integration requires TEAMS tier' });
    }

    // Save connection
    const updated = await prisma.organizer.update({
      where: { id: organizer.id },
      data: {
        shopifyAccessToken: encryptShopifyToken(accessToken.trim()),
        shopifyShopDomain: shopDomain,
        shopifyEnabled: true,
      },
      select: {
        shopifyEnabled: true,
        shopifyShopDomain: true,
      },
    });

    res.json({ success: true, data: updated });
  } catch (error: any) {
    respondShopifyError(res, 'connectShopify', error, 'Failed to connect Shopify');
  }
}

/**
 * Disconnect Shopify account
 * DELETE /api/shopify/connect
 */
export async function disconnectShopifyAccount(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    // Any tier: an organizer who left TEAMS can still remove their stored token.
    await disconnectShopify(organizer.id);

    res.json({ success: true, message: 'Shopify disconnected' });
  } catch (error: any) {
    respondShopifyError(res, 'disconnectShopifyAccount', error, 'Failed to disconnect Shopify');
  }
}

/**
 * Get Shopify connection status
 * GET /api/shopify/status
 */
export async function getShopifyConnectionStatus(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    // Any tier, like disconnect: the page has to know there is a connection to offer removing it.
    const status = await getShopifyStatus(organizer.id);

    res.json(status);
  } catch (error: any) {
    respondShopifyError(res, 'getShopifyConnectionStatus', error, 'Failed to get Shopify status');
  }
}

/**
 * Push single item to Shopify
 * POST /api/shopify/push/:itemId
 */
export async function pushItemAction(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    const { itemId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    if (!itemId) {
      return res.status(400).json({ message: 'itemId required' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    // Check TEAMS tier
    if (organizer.subscriptionTier !== 'TEAMS') {
      return res.status(403).json({ message: 'Shopify integration requires TEAMS tier' });
    }

    if (!organizer.shopifyEnabled) {
      return res.status(400).json({ message: 'Shopify not connected' });
    }

    // Verify item belongs to organizer
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      include: { sale: true },
    });

    // 2026-10-13: a kit may live outside any sale, so ownership falls back to Item.organizerId.
    if (!item || (item.sale?.organizerId ?? item.organizerId) !== organizer.id) {
      return res.status(403).json({ message: 'Item not found or does not belong to this organizer' });
    }

    // Bulk lots (ADR-136 Addendum C) are priced per 1,000 cards and counted in cards: Shopify cannot sell one.
    const lotRefusal = await marketplaceLotRefusal('Shopify', [itemId], prisma as any);
    if (lotRefusal) {
      return res.status(lotRefusal.status).json({ message: lotRefusal.message, code: lotRefusal.code });
    }

    if (item.draftStatus !== 'PUBLISHED') {
      return res.status(409).json({ code: 'ITEM_NOT_PUBLISHED', message: 'Publish this item on FindA.Sale before listing it on Shopify.' });
    }
    if (item.status !== 'AVAILABLE') {
      return res.status(409).json({ code: 'ITEM_NOT_AVAILABLE', message: 'Only an available item can be listed on Shopify.' });
    }
    if (pushesInFlight.has(itemId)) {
      return res.status(409).json({ code: 'PUSH_IN_PROGRESS', message: 'This item is already being sent to Shopify.' });
    }

    pushesInFlight.add(itemId);
    try {
      const listed = await prisma.shopifyListing.findUnique({ where: { itemId }, select: { status: true } });
      if (listed?.status === 'ACTIVE') {
        return res.status(409).json({ code: 'ALREADY_LISTED', message: 'This item is already listed on Shopify.' });
      }

      const result = await pushItemToShopify(itemId, organizer);

      res.json({
        success: true,
        data: {
          productId: result.productId,
          variantId: result.variantId,
          message: 'Item pushed to Shopify',
        },
      });
    } finally {
      pushesInFlight.delete(itemId);
    }
  } catch (error: any) {
    respondShopifyError(res, 'pushItemAction', error, 'Failed to push item to Shopify');
  }
}
