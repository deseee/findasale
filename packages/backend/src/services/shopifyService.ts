import axios, { AxiosInstance } from 'axios';
import { prisma } from '../lib/prisma';
import { Organizer, Item } from '@prisma/client';
import { loadPublishText } from './itemKitListing'; // 2026-10-13: a kit's Shopify body lists its components
import { safeErrorForLog } from '../utils/logMask';

/** A Shopify failure in words an organizer can read. Never carries the request (whose headers hold the access token). */
export class ShopifyError extends Error {
  constructor(public httpStatus: number, message: string) {
    super(message);
    this.name = 'ShopifyError';
  }
}

/**
 * utils/tokenCrypto throws at module load when its key is missing, so it is loaded on first use: without the key only
 * Shopify stops working, not everything that imports this file.
 */
const loadTokenCrypto = (): typeof import('../utils/tokenCrypto') =>
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('../utils/tokenCrypto');

/** The stored form of Organizer.shopifyAccessToken (enc:v1 envelope). */
export function encryptShopifyToken(accessToken: string): string {
  return loadTokenCrypto().encryptToken(accessToken);
}

/** Replace a token stored before encryption with its encrypted form, unless it changed meanwhile. Never throws. */
async function encryptStoredShopifyToken(organizerId: string, plain: string): Promise<void> {
  try {
    await prisma.organizer.updateMany({
      where: { id: organizerId, shopifyAccessToken: plain },
      data: { shopifyAccessToken: encryptShopifyToken(plain) },
    });
  } catch (err) {
    console.warn(`[Shopify] Could not encrypt the stored token of organizer ${organizerId}: ${(err as Error)?.name || 'Error'}`);
  }
}

/** Read Organizer.shopifyAccessToken. Tokens stored before encryption are plain text: they keep working and are encrypted here. */
function readShopifyToken(organizer: Organizer): string {
  const stored = organizer.shopifyAccessToken as string;
  if (stored.startsWith('enc:v1:')) return loadTokenCrypto().decryptToken(stored);
  void encryptStoredShopifyToken(organizer.id, stored);
  return stored;
}

/**
 * Feature: Shopify Cross-Listing
 * Service for managing Shopify product listings
 */

/**
 * Create an authenticated Axios client for a Shopify shop
 */
export function getShopifyClient(organizer: Organizer): AxiosInstance {
  if (!organizer.shopifyAccessToken || !organizer.shopifyShopDomain) {
    throw new ShopifyError(400, 'Shopify not connected for this organizer');
  }

  return axios.create({
    baseURL: `https://${organizer.shopifyShopDomain}/admin/api/2025-10`,
    headers: {
      'X-Shopify-Access-Token': readShopifyToken(organizer),
      'Content-Type': 'application/json',
    },
  });
}

/**
 * Push an item to Shopify as a product
 * Creates a product in Shopify and tracks the mapping in ShopifyListing
 */
export async function pushItemToShopify(
  itemId: string,
  organizer: Organizer
): Promise<{ productId: string; variantId: string }> {
  try {
    // Fetch item with photos
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      include: { photos: true },
    });

    if (!item) {
      throw new Error(`Item not found: ${itemId}`);
    }

    const client = getShopifyClient(organizer);

    // Prepare product payload
    const effectivePrice = item.price || 0;
    const publishText = await loadPublishText(item); // kit: description + Includes list; any other item: unchanged
    let images = item.photos
      ? item.photos
          .filter((p) => p.url)
          .map((p) => ({
            src: p.url,
            alt: item.title,
          }))
      : [];
    // A kit has photoUrls (copied from its components) but no Photo rows.
    if (images.length === 0 && Array.isArray(item.photoUrls)) {
      images = item.photoUrls.filter(Boolean).slice(0, 10).map((u) => ({ src: u, alt: item.title }));
    }

    const productPayload = {
      product: {
        title: item.title,
        body_html: publishText.description || '',
        vendor: organizer.businessName,
        product_type: item.category || 'General',
        tags: (item.tags || []).join(','),
        status: 'active',
        images: images,
        variants: [
          {
            price: effectivePrice.toFixed(2),
            sku: item.sku || itemId,
            inventory_quantity: Math.max((item.stockTotal ?? 1) - item.stockSold, 0),
            track_inventory: true,
            inventory_management: 'shopify',
          },
        ],
      },
    };

    // Create product on Shopify
    const response = await client.post('/products.json', productPayload);
    const product = response.data.product;
    const variant = product.variants[0];

    // Create ShopifyListing record
    const listing = await prisma.shopifyListing.upsert({
      where: { itemId },
      update: {
        shopifyProductId: product.id.toString(),
        shopifyVariantId: variant.id.toString(),
        syncedAt: new Date(),
        status: 'ACTIVE',
      },
      create: {
        itemId,
        organizerId: organizer.id,
        shopifyProductId: product.id.toString(),
        shopifyVariantId: variant.id.toString(),
        status: 'ACTIVE',
      },
    });

    return {
      productId: listing.shopifyProductId,
      variantId: listing.shopifyVariantId || '',
    };
  } catch (error: any) {
    const status = error.response?.status;

    if (status === 401 || status === 403) {
      // Token expired or revoked
      await prisma.organizer.update({
        where: { id: organizer.id },
        data: {
          shopifyEnabled: false,
          shopifyAccessToken: null,
        },
      });
      throw new ShopifyError(409, 'Shopify authentication failed. Please reconnect.');
    }

    if (status === 422) {
      // Validation error from Shopify (e.g. bad field, duplicate SKU)
      const details =
        error.response?.data?.errors &&
        typeof error.response.data.errors === 'object'
          ? Object.entries(error.response.data.errors)
              .map(([field, msgs]) => `${field}: ${Array.isArray(msgs) ? msgs.join(', ') : msgs}`)
              .join('; ')
          : 'Shopify rejected the product data.';
      throw new ShopifyError(422, `Shopify rejected this item: ${details}`);
    }

    if (status === 429) {
      // Rate limited by Shopify
      throw new ShopifyError(429, 'Shopify is rate limiting requests right now. Please try again in a minute.');
    }

    if (error instanceof ShopifyError) throw error;
    // Never rethrow the axios error itself: printing it would print the request's headers.
    throw new Error(`Shopify push failed (${status ? `HTTP ${status}` : 'no answer'}): ${safeErrorForLog(error)}`);
  }
}

/**
 * Mark a Shopify item as sold by setting inventory to 0
 */
export async function markShopifyItemSold(itemId: string): Promise<void> {
  try {
    const listing = await prisma.shopifyListing.findUnique({
      where: { itemId },
      include: { organizer: true },
    });

    if (!listing || !listing.organizer) {
      // Item not listed on Shopify or organizer not found
      return;
    }

    const client = getShopifyClient(listing.organizer);

    // Set inventory to 0 on Shopify.
    // shopifyVariantId is a VARIANT id, not an inventory_item_id, and
    // inventory_levels requires both an inventory_item_id and a location_id.
    // Resolve both at runtime: GET the variant for its inventory_item_id,
    // GET the primary location for a location_id, then set the level to 0.
    if (listing.shopifyVariantId) {
      // 1. Resolve the variant's inventory_item_id
      const variantResp = await client.get(`/variants/${listing.shopifyVariantId}.json`);
      const inventoryItemId = variantResp.data?.variant?.inventory_item_id;

      // 2. Resolve a location_id (use the first/primary location)
      const locationsResp = await client.get(`/locations.json`);
      const locations = locationsResp.data?.locations || [];
      const locationId =
        locations.find((l: any) => l.active)?.id || locations[0]?.id;

      // 3. Set available inventory to 0 at that location
      if (inventoryItemId && locationId) {
        await client.post(`/inventory_levels/set.json`, {
          location_id: locationId,
          inventory_item_id: inventoryItemId,
          available: 0,
        });
      } else {
        console.error(
          `[Shopify] Could not resolve inventory_item_id (${inventoryItemId}) or location_id (${locationId}) for item ${itemId}`
        );
      }
    }

    // Update listing status
    await prisma.shopifyListing.update({
      where: { itemId },
      data: {
        status: 'SOLD',
      },
    });
  } catch (error: any) {
    // Log but don't throw — fire-and-forget
    console.error(`[Shopify] Failed to mark item ${itemId} as sold:`, error.message);
  }
}

/**
 * Remove/unpublish an item from Shopify — fires when an item is deleted (or otherwise
 * pulled) on the FindA.Sale side so the Shopify listing doesn't dangle.
 *
 * Defaults to a soft unpublish (archives the product on Shopify — reversible, matches
 * the ShopifyListing.status "REMOVED" state already modeled in schema.prisma) rather
 * than a hard delete, mirroring markShopifyItemSold's non-destructive style. Pass
 * hardDelete=true to permanently delete the Shopify product instead.
 */
export async function removeItemFromShopify(itemId: string, hardDelete = false): Promise<void> {
  try {
    const listing = await prisma.shopifyListing.findUnique({
      where: { itemId },
      include: { organizer: true },
    });

    if (!listing || !listing.organizer) {
      // Item not listed on Shopify or organizer not found
      return;
    }

    const client = getShopifyClient(listing.organizer);

    if (hardDelete) {
      await client.delete(`/products/${listing.shopifyProductId}.json`);
    } else {
      // Soft-unpublish: archive the product (removes it from the Online Store sales
      // channel, reversible) rather than permanently deleting it.
      await client.put(`/products/${listing.shopifyProductId}.json`, {
        product: {
          id: listing.shopifyProductId,
          status: 'archived',
        },
      });
    }

    // Update listing status
    await prisma.shopifyListing.update({
      where: { itemId },
      data: {
        status: 'REMOVED',
      },
    });
  } catch (error: any) {
    // Log but don't throw — fire-and-forget, must never block the FindA.Sale-side action
    console.error(`[Shopify] Failed to remove item ${itemId} from Shopify:`, error.message);
  }
}

/**
 * Propagate FindA.Sale-side price and/or quantity edits to an already-pushed
 * Shopify product. Fires from the item update path when an organizer changes an
 * item's price or quantity on FindA.Sale and that item is cross-listed on Shopify.
 *
 * - price   -> updates the variant price (REST variant update).
 * - quantity-> sets the available inventory level (same variant -> inventory_item_id
 *   -> location_id resolution used by markShopifyItemSold).
 *
 * No-ops cleanly (returns early, never throws) when the item was never pushed to
 * Shopify, the organizer is missing, or the listing is not ACTIVE (so a SOLD/REMOVED
 * listing is never resurrected by a later price/quantity edit). Fire-and-forget:
 * swallows its own errors so it can never block the FindA.Sale-side item save.
 */
export async function updateShopifyProductFields(
  itemId: string,
  fields: { price?: number; quantity?: number }
): Promise<void> {
  try {
    // Nothing to push
    if (
      (fields.price === undefined || fields.price === null) &&
      (fields.quantity === undefined || fields.quantity === null)
    ) {
      return;
    }

    const listing = await prisma.shopifyListing.findUnique({
      where: { itemId },
      include: { organizer: true },
    });

    // Item not listed on Shopify, organizer missing, or listing no longer active
    if (!listing || !listing.organizer || listing.status !== 'ACTIVE') {
      return;
    }

    const client = getShopifyClient(listing.organizer);

    // 1. Push price to the variant (REST variant update — partial body is allowed
    //    for variant updates, only product/inventory need full objects).
    if (
      fields.price !== undefined &&
      fields.price !== null &&
      listing.shopifyVariantId
    ) {
      await client.put(`/variants/${listing.shopifyVariantId}.json`, {
        variant: {
          id: listing.shopifyVariantId,
          price: Number(fields.price).toFixed(2),
        },
      });
    }

    // 2. Push quantity to the inventory level. shopifyVariantId is a VARIANT id, not
    //    an inventory_item_id, and inventory_levels requires both an inventory_item_id
    //    and a location_id — resolve both at runtime exactly like markShopifyItemSold.
    if (
      fields.quantity !== undefined &&
      fields.quantity !== null &&
      listing.shopifyVariantId
    ) {
      const variantResp = await client.get(`/variants/${listing.shopifyVariantId}.json`);
      const inventoryItemId = variantResp.data?.variant?.inventory_item_id;

      const locationsResp = await client.get(`/locations.json`);
      const locations = locationsResp.data?.locations || [];
      const locationId =
        locations.find((l: any) => l.active)?.id || locations[0]?.id;

      if (inventoryItemId && locationId) {
        await client.post(`/inventory_levels/set.json`, {
          location_id: locationId,
          inventory_item_id: inventoryItemId,
          available: Math.max(0, Math.trunc(Number(fields.quantity))),
        });
      } else {
        console.error(
          `[Shopify] Could not resolve inventory_item_id (${inventoryItemId}) or location_id (${locationId}) for item ${itemId}`
        );
      }
    }

    // Touch syncedAt so status/getShopifyStatus reflect the propagation
    await prisma.shopifyListing.update({
      where: { itemId },
      data: { syncedAt: new Date() },
    });
  } catch (error: any) {
    // Log but don't throw — fire-and-forget, must never block the FindA.Sale-side save
    console.error(
      `[Shopify] Failed to propagate price/quantity for item ${itemId}:`,
      error.message
    );
  }
}

/**
 * Disconnect Shopify from an organizer
 */
export async function disconnectShopify(organizerId: string): Promise<void> {
  await prisma.organizer.update({
    where: { id: organizerId },
    data: {
      shopifyAccessToken: null,
      shopifyShopDomain: null,
      shopifyEnabled: false,
    },
  });
}

/**
 * Get Shopify connection status for an organizer
 */
export async function getShopifyStatus(organizerId: string) {
  const organizer = await prisma.organizer.findUnique({
    where: { id: organizerId },
    select: {
      shopifyEnabled: true,
      shopifyShopDomain: true,
    },
  });

  if (!organizer) {
    throw new Error('Organizer not found');
  }

  const listingCount = await prisma.shopifyListing.count({
    where: {
      organizerId,
      status: 'ACTIVE',
    },
  });

  return {
    connected: organizer.shopifyEnabled,
    shopDomain: organizer.shopifyShopDomain || null,
    listingCount,
  };
}
