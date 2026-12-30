/**
 * SaleOGMeta — Feature #33 Share Card Factory
 *
 * Renders OG and Twitter Card meta tags for sale detail pages.
 * Uses Cloudinary-generated preview images.
 */

import Head from 'next/head';
import { generateSaleOGImage } from '../lib/ogImage';
import { SHORT_DAY_AND_YEAR, formatSaleDateRange } from '../lib/saleDates';

interface Sale {
  id: string;
  title: string;
  description?: string;
  startDate?: string;
  endDate?: string;
  saleTimeZone?: string;
  datesAreDayOnly?: boolean;
  city?: string;
  state?: string;
  saleType?: string;
  photos?: Array<{ publicId?: string; url?: string }>;
  address?: string;
  organizer?: {
    businessName?: string;
    subscriptionTier?: string;
    removeWatermarkEnabled?: boolean;
  };
  items?: Array<{ id: string }>;
}

interface SaleOGMetaProps {
  sale: Sale;
  /**
   * Optional override for canonical URL.
   * Defaults to `https://finda.sale/sales/{id}`
   */
  canonicalUrl?: string;
  /** The browser and search title, when it should say more than the link preview's (lib/seo/salePage saleHeadTitle). */
  headTitle?: string;
  /**
   * Optional override for description.
   * Defaults to sale.description or auto-generated summary.
   */
  description?: string;
  /**
   * Optional organizer object for watermark policy.
   * If not provided, defaults to sale.organizer.
   */
  organizer?: {
    subscriptionTier?: string;
    removeWatermarkEnabled?: boolean;
  };
}

export default function SaleOGMeta({
  sale,
  canonicalUrl,
  headTitle,
  description,
  organizer,
}: SaleOGMetaProps) {
  // Get Cloudinary cloud name from environment
  const cloudName = process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME || 'db8yhzjdq';

  // Determine which organizer object to use (passed prop or sale.organizer)
  const effectiveOrganizer = organizer || sale.organizer;

  // Calculate watermark policy: apply watermark UNLESS organizer is TEAMS tier AND toggle is on
  const shouldApplyWatermark = !(
    effectiveOrganizer?.subscriptionTier === 'TEAMS' && effectiveOrganizer?.removeWatermarkEnabled
  );

  // Extract first photo's Cloudinary public ID if available
  let cloudinaryPublicId: string | undefined;
  if (sale.photos && sale.photos.length > 0) {
    // If photo has explicit publicId, use it; otherwise try to extract from URL
    if (sale.photos[0].publicId) {
      cloudinaryPublicId = sale.photos[0].publicId;
    } else if (
      sale.photos[0].url &&
      sale.photos[0].url.includes('res.cloudinary.com')
    ) {
      // Extract public ID from Cloudinary URL
      // Format: https://res.cloudinary.com/{cloud}/upload/{transforms}/{public_id}.jpg
      const matches = sale.photos[0].url.match(
        /\/upload\/(?:[^/]*\/)*(.+?)(?:\.\w+)?$/
      );
      if (matches && matches[1]) {
        cloudinaryPublicId = matches[1];
      }
    }
  }

  // Format dates for display
  let dateRange = '';
  if (sale.startDate && sale.endDate) {
    dateRange = formatSaleDateRange(sale, { end: SHORT_DAY_AND_YEAR, separator: '–' });
  }

  // Build location string
  const location = sale.city && sale.state ? `${sale.city}, ${sale.state}` : '';

  // Generate OG image URL
  const ogImageUrl = generateSaleOGImage({
    cloudName,
    saleTitle: sale.title,
    saleDate: dateRange,
    location,
    cloudinaryPublicId,
    itemCount: sale.items?.length,
    organizerName: sale.organizer?.businessName,
    shouldApplyWatermark,
  });

  // Sale type label mapping
  const SALE_TYPE_LABELS: Record<string, string> = {
    ESTATE: 'Estate Sale',
    YARD: 'Yard Sale',
    GARAGE: 'Yard Sale',
    MOVING: 'Moving Sale',
    DOWNSIZING: 'Downsizing Sale',
    AUCTION: 'Auction',
    FLEA_MARKET: 'Flea Market',
    SWAP_MEET: 'Swap Meet',
    POPUP: 'Pop-Up Sale',
    LIQUIDATION: 'Liquidation Sale',
    CHARITY: 'Charity Sale',
    RETAIL: 'Retail Store',
    ONLINE: 'Online Sale',
    CONSIGNMENT: 'Consignment Sale',
    BOOTH: 'Vendor Booth',
    BUSINESS_CORPORATE: 'Corporate Sale',
  };

  // Default description
  const saleTypeLabel = SALE_TYPE_LABELS[sale.saleType || ''] ?? 'Sale';
  const metaDescription =
    description ||
    sale.description ||
    `${saleTypeLabel} in ${location} with ${sale.items?.length || 0} items. ${dateRange}`.trim();

  // Canonical URL
  const url =
    canonicalUrl ||
    (typeof window !== 'undefined'
      ? `${window.location.origin}/sales/${sale.id}`
      : `https://finda.sale/sales/${sale.id}`);

  return (
    <Head>
      {/* Standard meta tags */}
      <title>{headTitle ?? `${sale.title}. FindA.Sale`}</title>
      <meta name="description" content={metaDescription} />

      {/* Open Graph (Facebook, LinkedIn, etc.) */}
      <meta property="og:title" content={`${sale.title}. FindA.Sale`} />
      <meta property="og:description" content={metaDescription} />
      <meta property="og:image" content={ogImageUrl} />
      <meta property="og:image:width" content="1200" />
      <meta property="og:image:height" content="630" />
      <meta property="og:url" content={url} />
      <meta property="og:type" content="website" key="og:type" />
      <meta property="og:site_name" content="FindA.Sale" key="og:site_name" />

      {/* Twitter Card */}
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={`${sale.title}. FindA.Sale`} />
      <meta name="twitter:description" content={metaDescription} />
      <meta name="twitter:image" content={ogImageUrl} />

      {/* Canonical link */}
      <link rel="canonical" href={url} key="canonical" />
    </Head>
  );
}
