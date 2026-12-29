/**
 * ItemOGMeta — Feature #33 Share Card Factory / Feature #400 Loot Link
 *
 * Renders OG and Twitter Card meta tags for item detail pages.
 * Uses Cloudinary-generated preview images.
 */

import Head from 'next/head';
import { generateItemOGImage } from '../lib/ogImage';
import { shopperConditionText } from '../lib/shopperCondition';

interface ItemPhoto {
  publicId?: string;
  url?: string;
}

interface Item {
  id: string;
  title: string;
  description?: string;
  price?: number;
  auctionStartPrice?: number;
  currentBid?: number;
  condition?: string;
  category?: string;
  photos?: ItemPhoto[];
}

interface ItemOGMetaProps {
  item: Item;
  saleName: string;
  saleId: string;
  /**
   * Optional override for canonical URL.
   * Defaults to `https://finda.sale/items/{itemId}`
   */
  canonicalUrl?: string;
  /**
   * Optional override for description.
   * Defaults to item.description or auto-generated summary.
   */
  description?: string;
  /** "Kit of 3 pieces" or "Lot of 8 pieces", added to the generated description. */
  contentsText?: string | null;
  /**
   * Optional organizer object for watermark policy.
   */
  organizer?: {
    subscriptionTier?: string;
    removeWatermarkEnabled?: boolean;
  };
}

export default function ItemOGMeta({
  item,
  saleName,
  saleId,
  canonicalUrl,
  description,
  contentsText,
  organizer,
}: ItemOGMetaProps) {
  // Get Cloudinary cloud name from environment
  const cloudName = process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME || 'db8yhzjdq';

  // Calculate watermark policy: apply watermark UNLESS organizer is TEAMS tier AND toggle is on
  const shouldApplyWatermark = !(
    organizer?.subscriptionTier === 'TEAMS' && organizer?.removeWatermarkEnabled
  );

  // Extract first photo's Cloudinary public ID if available
  let cloudinaryPublicId: string | undefined;
  if (item.photos && item.photos.length > 0) {
    // If photo has explicit publicId, use it; otherwise try to extract from URL
    if (item.photos[0].publicId) {
      cloudinaryPublicId = item.photos[0].publicId;
    } else if (
      item.photos[0].url &&
      item.photos[0].url.includes('res.cloudinary.com')
    ) {
      // Extract public ID from Cloudinary URL
      // Format: https://res.cloudinary.com/{cloud}/upload/{transforms}/{public_id}.jpg
      const matches = item.photos[0].url.match(
        /\/upload\/(?:[^/]*\/)*(.+?)(?:\.\w+)?$/
      );
      if (matches && matches[1]) {
        cloudinaryPublicId = matches[1];
      }
    }
  }

  // Determine display price
  let displayPrice: number | undefined;
  if (item.price && item.price > 0) {
    displayPrice = item.price;
  } else if (item.currentBid && item.currentBid > 0) {
    displayPrice = item.currentBid;
  } else if (item.auctionStartPrice && item.auctionStartPrice > 0) {
    displayPrice = item.auctionStartPrice;
  }

  // Generate OG image URL.
  // Only use the Cloudinary overlay generator when we have a real Cloudinary public_id.
  // Seed/external photos (picsum.photos, etc.) don't have a public_id so we use the raw URL
  // directly — the Cloudinary fallback path was generating an invalid URL (no base public_id).
  let ogImageUrl: string | undefined;
  const isCloudinaryImage = !!cloudinaryPublicId;
  if (cloudinaryPublicId) {
    ogImageUrl = generateItemOGImage({
      cloudName,
      itemTitle: item.title,
      saleTitle: saleName,
      price: displayPrice,
      condition: shopperConditionText(item.condition) || undefined,
      cloudinaryPublicId,
      shouldApplyWatermark,
    });
  } else if (item.photos && item.photos.length > 0 && item.photos[0].url) {
    // Non-Cloudinary photo — use raw URL; no branded overlay but no broken image either
    ogImageUrl = item.photos[0].url;
  }
  // If no photo at all: og:image tags are omitted and FB falls back to page content

  // Build rich description: "$X · Category · Available at Sale Name"
  const priceStr = displayPrice ? `$${displayPrice.toFixed(2)}` : null;
  const categoryStr = item.category ? item.category.replace(/_/g, ' ') : null;
  const richDescription = [priceStr, categoryStr, contentsText, `Available at ${saleName}`]
    .filter(Boolean)
    .join(' · ');

  const metaDescription =
    description ||
    richDescription ||
    item.description ||
    `${item.title} from ${saleName}`.trim();

  // og:title: "[Item Title] — [Sale Name] on FindA.Sale"
  const ogTitle = `${item.title}. ${saleName} on FindA.Sale`;

  // Canonical URL — use /items/{id} deep-link format (Loot Link)
  const url =
    canonicalUrl ||
    (typeof window !== 'undefined'
      ? `${window.location.origin}/items/${item.id}`
      : `https://finda.sale/items/${item.id}`);

  return (
    <Head>
      {/* Standard meta tags */}
      <title>{`${item.title ?? ''}. ${saleName ?? ''} | FindA.Sale`}</title>
      <meta name="description" content={metaDescription} />

      {/* Open Graph (Facebook, LinkedIn, etc.) */}
      <meta property="og:title" content={ogTitle} />
      <meta property="og:description" content={metaDescription} />
      {ogImageUrl && <meta property="og:image" content={ogImageUrl} />}
      {ogImageUrl && isCloudinaryImage && <meta property="og:image:width" content="1200" />}
      {ogImageUrl && isCloudinaryImage && <meta property="og:image:height" content="630" />}
      <meta property="og:url" content={url} />
      <meta property="og:type" content="product" key="og:type" />
      <meta property="og:site_name" content="FindA.Sale" key="og:site_name" />

      {/* Twitter Card */}
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={ogTitle} />
      <meta name="twitter:description" content={metaDescription} />
      {ogImageUrl && <meta name="twitter:image" content={ogImageUrl} />}

      {/* Canonical link */}
      <link rel="canonical" href={url} key="canonical" />
    </Head>
  );
}
