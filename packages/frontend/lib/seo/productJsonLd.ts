/**
 * Product JSON-LD for the items on a sale page.
 *
 * One object with an @graph, never a top-level array: Safari reads every ld+json block on a page and throws
 * "undefined is not an object (evaluating 'r["@context"].toLowerCase')" when the parsed value has no @context
 * of its own. The @context therefore sits on the wrapper only, not on the entries.
 */
import type { JsonLdNode } from './eventJsonLd';

export interface ProductJsonLdItem {
  title: string;
  description?: string | null;
  photoUrls?: string[] | null;
  category?: string | null;
  condition?: string | null;
  price?: number | null;
}

const CONDITION_SCHEMA: Record<string, string> = {
  NEW: 'https://schema.org/NewCondition',
  LIKE_NEW: 'https://schema.org/RefurbishedCondition',
  EXCELLENT: 'https://schema.org/RefurbishedCondition',
  GOOD: 'https://schema.org/UsedCondition',
  FAIR: 'https://schema.org/UsedCondition',
  POOR: 'https://schema.org/UsedCondition',
  USED: 'https://schema.org/UsedCondition',
  REFURBISHED: 'https://schema.org/RefurbishedCondition',
};

export function buildSaleProductsJsonLd(items: ProductJsonLdItem[], sellerName: string): JsonLdNode {
  return {
    '@context': 'https://schema.org',
    '@graph': items.map((item) => {
      const itemCondition = item.condition
        ? CONDITION_SCHEMA[item.condition.toUpperCase()] || 'https://schema.org/UsedCondition'
        : undefined;
      return {
        '@type': 'Product',
        name: item.title,
        ...(item.description ? { description: item.description } : {}),
        ...(item.photoUrls?.[0] ? { image: item.photoUrls[0] } : {}),
        ...(item.category ? { category: item.category } : {}),
        ...(itemCondition ? { itemCondition } : {}),
        offers: {
          '@type': 'Offer',
          priceCurrency: 'USD',
          ...(item.price != null ? { price: item.price.toFixed(2) } : {}),
          availability: 'https://schema.org/InStock',
          seller: { '@type': 'Organization', name: sellerName },
        },
      };
    }),
  };
}
