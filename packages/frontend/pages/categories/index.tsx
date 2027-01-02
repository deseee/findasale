/**
 * Feature #4: Category listing page — /categories
 * Displays all available item categories with counts, linking to /categories/[category].
 */
import React from 'react';
import { jsonLdSafe } from '@/lib/jsonLdSafe';
import Head from 'next/head';
import Link from 'next/link';
import type { GetStaticProps } from 'next';
import { useQuery } from '@tanstack/react-query';
import api from '../../lib/api';
import { formatCategoryLabel } from '../../lib/itemConstants';
import { categoryHref, coinsPath, countInCategory } from '../../lib/categoryMatch';
import { serverFetch } from '@/lib/serverFetch';

const CATEGORY_ICONS: Record<string, string> = {
  // --- Generic / top-level fallbacks ---
  furniture: '🪑',
  decor: '🏺',
  vintage: '🕰️',
  textiles: '🧵',
  collectibles: '🏆',
  art: '🎨',
  antiques: '⚱️',
  jewelry: '💎',
  books: '📚',
  tools: '🔧',
  electronics: '💻',
  clothing: '👗',
  home: '🏠',
  other: '📦',

  // --- Comics & pop culture ---
  comics: '🦸',
  'comics & graphic novels': '🦸',
  'graphic novels': '🦸',
  'comic books': '🦸',
  'manga & anime': '⛩️',
  'trading cards': '🃏',
  'sports trading cards': '🃏',
  'non-sport trading cards': '🃏',
  'ccg individual cards': '🃏',
  'ccg sets & collections': '🃏',
  'action figures': '🤖',
  'action figures & accessories': '🤖',
  'diecast & toy vehicles': '🚗',
  'toy vehicles': '🚗',

  // --- Toys & games ---
  toys: '🧸',
  'dolls & bears': '🧸',
  'dolls & doll playsets': '🧸',
  'stuffed animals': '🧸',
  'plush figures': '🧸',
  'board games': '🎲',
  'board & traditional games': '🎲',
  'puzzles': '🧩',
  'jigsaw puzzles': '🧩',
  'vintage & antique toys': '🪀',
  'building sets': '🧱',
  'lego sets': '🧱',

  // --- Video games & gaming ---
  'video games': '🎮',
  'video game consoles': '🎮',
  'video game accessories': '🎮',
  'retro gaming': '🕹️',
  'pc games': '🎮',
  gaming: '🎮',

  // --- Clothing & accessories ---
  "men's clothing": '👔',
  "women's clothing": '👗',
  "children's clothing": '👕',
  "kids' clothing": '👕',
  'shoes': '👟',
  "men's shoes": '👞',
  "women's shoes": '👠',
  'boots': '🥾',
  'hats': '🎩',
  'caps & hats': '🧢',
  'sunglasses': '🕶️',
  'scarves': '🧣',
  'gloves': '🧤',
  'handbags': '👜',
  'purses & handbags': '👜',
  'wallets': '👛',
  'belts': '👔',
  'vintage clothing': '👗',
  'vintage accessories': '🕶️',
  'coats & jackets': '🧥',

  // --- Jewelry ---
  'rings': '💍',
  'necklaces': '📿',
  'necklaces & pendants': '📿',
  'bracelets': '⌚',
  'earrings': '👂',
  'brooches & pins': '📌',
  'watches': '⌚',
  'pocket watches': '⌚',
  'vintage watches': '⌚',
  'fine jewelry': '💎',
  'costume jewelry': '💫',
  'men\'s jewelry': '💎',

  // --- Kitchen & home ---
  'kitchen': '🍳',
  'cookware': '🍳',
  'bakeware': '🧁',
  'flatware': '🍴',
  'silverware & flatware': '🍴',
  'dishware': '🍽️',
  'dishes & serving dishes': '🍽️',
  'glassware & drinkware': '🥂',
  'glasses & drinkware': '🥂',
  'small kitchen appliances': '🔌',
  'kitchen appliances': '🔌',
  'mixing bowls': '🥣',
  'kitchen tools': '🥄',
  'pots & pans': '🍳',
  'cast iron': '🍳',

  // --- Coins & stamps ---
  'coins': '💰',
  'us coins': '💰',
  'world coins': '💰',
  'coin collections': '💰',
  'stamps': '✉️',
  'us stamps': '✉️',
  'world stamps': '✉️',
  'postcards': '🗺️',
  'ephemera': '📜',
  'paper money': '💵',
  'us paper money': '💵',

  // --- Textiles & soft furnishings ---
  'rugs': '🏠',
  'area rugs': '🏠',
  'curtains': '🪟',
  'window treatments': '🪟',
  'bedding': '🛏️',
  'bed linens': '🛏️',
  'comforters': '🛏️',
  'pillows': '🛋️',
  'throw pillows': '🛋️',
  'blankets': '🛏️',
  'quilts': '🧵',
  'tapestries': '🧵',
  'tablecloths': '🍽️',

  // --- Electronics ---
  'cameras': '📷',
  'cameras & photography': '📷',
  'film cameras': '📷',
  'digital cameras': '📷',
  'camera lenses': '🔭',
  'phones': '📱',
  'cell phones': '📱',
  'smartphones': '📱',
  'tablets': '📱',
  'computers': '💻',
  'laptops': '💻',
  'desktops': '🖥️',
  'monitors': '🖥️',
  'audio': '🔊',
  'home audio': '🔊',
  'speakers': '🔊',
  'headphones': '🎧',
  'radios': '📻',
  'televisions': '📺',
  'tvs': '📺',
  'vcrs': '📼',
  'dvd players': '📀',
  'vintage electronics': '📻',
  'ham radio': '📻',

  // --- Sports & fitness ---
  'sports': '⚽',
  'sports equipment': '⚽',
  'exercise & fitness': '🏋️',
  'fitness equipment': '🏋️',
  'camping & outdoor': '⛺',
  'camping & hiking': '⛺',
  'fishing': '🎣',
  'hunting': '🏹',
  'golf': '⛳',
  'golf clubs': '⛳',
  'bicycles': '🚲',
  'bikes': '🚲',
  'skiing & snowboarding': '⛷️',

  // --- Music & media ---
  'vinyl records': '🎵',
  'records': '🎵',
  '33 rpm': '🎵',
  '45 rpm': '🎵',
  '78 rpm': '🎵',
  'cds': '💿',
  'dvds': '📀',
  'blu-ray': '📀',
  'vhs': '📼',
  'cassette tapes': '📼',
  'music': '🎵',
  'music memorabilia': '🎵',

  // --- Musical instruments ---
  'musical instruments': '🎸',
  'guitar': '🎸',
  'guitars': '🎸',
  'piano': '🎹',
  'keyboards': '🎹',
  'drums': '🥁',
  'drum sets': '🥁',
  'brass instruments': '🎺',
  'woodwind instruments': '🎷',
  'string instruments': '🎻',
  'violin': '🎻',

  // --- Art & décor ---
  'paintings': '🖼️',
  'prints': '🖼️',
  'art prints': '🖼️',
  'sculptures': '🗿',
  'photography': '📷',
  'fine art photography': '📷',
  'mirrors': '🪞',
  'frames': '🖼️',
  'picture frames': '🖼️',
  'wall art': '🖼️',
  'lamps': '💡',
  'lighting': '💡',
  'floor lamps': '💡',
  'table lamps': '💡',
  'chandeliers': '💡',
  'light fixtures': '💡',

  // --- Books & paper ---
  'hardcover books': '📚',
  'paperback books': '📖',
  'fiction books': '📖',
  'nonfiction': '📚',
  'children\'s books': '📖',
  'cookbooks': '📚',
  'magazines': '📰',
  'newspapers': '📰',
  'maps': '🗺️',
  'antique maps': '🗺️',
  'globes': '🌍',

  // --- Holidays & seasonal ---
  'holiday': '🎄',
  'christmas': '🎄',
  'christmas décor': '🎄',
  'holiday décor': '🎄',
  'halloween': '🎃',
  'halloween décor': '🎃',
  'easter': '🐰',
  'thanksgiving': '🦃',
  'seasonal décor': '🎄',

  // --- Garden & outdoor ---
  'garden': '🌿',
  'gardening': '🌿',
  'garden tools': '🌿',
  'yard tools': '🌿',
  'lawn equipment': '🌱',
  'outdoor décor': '🌸',
  'planters': '🪴',
  'patio furniture': '🪑',
  'outdoor furniture': '🪑',

  // --- Automotive ---
  'cars': '🚗',
  'automobiles': '🚗',
  'motorcycles': '🏍️',
  'auto parts': '🔩',
  'car parts': '🔩',
  'automotive': '🚗',

  // --- Dolls, figurines & porcelain ---
  'dolls': '🧸',
  'figurines': '🏺',
  'porcelain figurines': '🏺',
  'ceramic figurines': '🏺',
  'glass figurines': '🏺',
  'vintage dolls': '🧸',
  'barbie': '🧸',

  // --- Military & western ---
  'military': '🎖️',
  'militaria': '🎖️',
  'military surplus': '🎖️',
  'western': '🤠',
  'cowboy': '🤠',

  // --- Sewing, crafts & hobbies ---
  'sewing': '🧵',
  'quilting': '🧵',
  'crafts': '✂️',
  'craft supplies': '✂️',
  'knitting': '🧶',
  'yarn': '🧶',
  'scrapbooking': '✂️',
  'art supplies': '🎨',

  // --- Scientific & optical ---
  'scientific instruments': '🔬',
  'telescopes': '🔭',
  'microscopes': '🔬',
  'binoculars': '🔭',

  // --- Furniture subcategories ---
  'sofas': '🛋️',
  'chairs': '🪑',
  'tables': '🪑',
  'dressers': '🪑',
  'bookcases': '📚',
  'bookshelves': '📚',
  'desks': '🖥️',
  'beds': '🛏️',
  'bedroom furniture': '🛏️',
  'dining furniture': '🍽️',

  // --- Pottery, glass & ceramics ---
  'pottery': '🏺',
  'ceramics': '🏺',
  'glassware': '🥂',
  'crystal': '🥂',
  'stoneware': '🏺',

  // --- L-002: long-tail leaf names that previously fell through to 📦 ---
  'pipe fittings': '🔧',
  'tins': '🥫',
  'ashtrays': '🚬',
  'signs': '📢',
  'manuals, inserts & box art': '📄',
  'manuals & inserts': '📄',
  'box art': '📄',
  'other retail store ads': '📢',
  'retail store ads': '📢',
  'tracksuits & sets': '🩳',
  'tracksuits': '🩳',
  'other us politics collectibles': '🎗️',
  'us politics collectibles': '🎗️',
  'political memorabilia': '🎗️',
  'coins & currency': '💰',
};

/**
 * L-002: Per-parent fallback icons. When a leaf label has no exact match in
 * CATEGORY_ICONS, we look at the parent segment(s) of the original eBay path
 * (colon-delimited) and fall back to a sensible parent icon instead of the
 * generic 📦 box. Keys are lowercase substrings tested against the full raw
 * category path.
 */
const PARENT_FALLBACK_ICONS: Array<[RegExp, string]> = [
  [/coin|numismat|currency|paper money|bullion/i, '💰'],
  [/stamp/i, '✉️'],
  [/comic|graphic novel|manga/i, '🦸'],
  [/card/i, '🃏'],
  [/politic|campaign|election/i, '🎗️'],
  [/advertis|\bads?\b|sign|poster/i, '📢'],
  [/book|magazine|manual|paper|ephemera/i, '📚'],
  [/jewelry|jewellery|ring|necklace|bracelet|earring/i, '💎'],
  [/cloth|apparel|shirt|pant|dress|tracksuit|jacket|coat/i, '👕'],
  [/shoe|sneaker|boot|footwear/i, '👟'],
  [/toy|doll|figure|lego|game/i, '🧸'],
  [/kitchen|cookware|dish|glass|flatware/i, '🍳'],
  [/electronic|camera|phone|computer|audio|video/i, '💻'],
  [/furniture|chair|table|sofa|desk|dresser/i, '🪑'],
  [/tool|hardware|fitting|fastener/i, '🔧'],
  [/military|militaria/i, '🎖️'],
  [/art|painting|print|sculpture/i, '🎨'],
  [/tin|canister/i, '🥫'],
];

/**
 * L-003: Hyper-specific numismatic / grading leaf labels (e.g. coin-year ranges
 * like "Eisenhower (1971-78)") should not surface as top-level categories next
 * to clean labels like "Comics". We roll them up under a "Coins & Currency"
 * parent. Detection: a year-range in parentheses "(YYYY-YY)" or "(YYYY-YYYY)",
 * or known numismatic series names paired with a parenthetical date.
 *
 * Returns the parent's label if the leaf should be rolled up, otherwise null. A name filed under something else
 * ("Comics:Golden Age (1938-56)") is no coin, whatever years it holds.
 */
const COIN_YEAR_RANGE = /\(\s*\d{4}\s*[-–]\s*\d{2,4}\s*\)/;
const NUMISMATIC_SERIES = /(eisenhower|morgan|peace dollar|sacagawea|kennedy half|franklin half|walking liberty|barber|seated liberty|mercury dime|roosevelt dime|washington quarter|standing liberty|buffalo nickel|jefferson nickel|lincoln cent|wheat (cent|penny)|indian head|flying eagle|liberty head|saint[- ]gaudens|double eagle|gold eagle|silver eagle|draped bust|capped bust|large cent|half cent|two cent|three cent|twenty cent|trade dollar)/i;

function rollupLabel(rawCategory: string, formattedLabel: string): string | null {
  // A parenthetical year-range is the strongest grading/series signal; a known
  // coin series name (with or without a date) is also numismatic noise at top level.
  if (coinsPath(rawCategory) === null) return null;
  if (
    COIN_YEAR_RANGE.test(formattedLabel) ||
    COIN_YEAR_RANGE.test(rawCategory) ||
    NUMISMATIC_SERIES.test(formattedLabel) ||
    NUMISMATIC_SERIES.test(rawCategory)
  ) {
    return 'Coins & Currency';
  }
  return null;
}

/**
 * M-008: Normalize a label for dedupe/grouping. Trims, lowercases, and collapses
 * internal whitespace so "Tins", "tins ", and "Tins  " all map to one group.
 */
function normalizeKey(s: string): string {
  return s.toLowerCase().trim().replace(/\s+/g, ' ');
}

/** Resolve the emoji for a grouped category, with per-parent fallback (L-002). */
function resolveIcon(displayLabel: string, normalizedDisplay: string, rawCategory: string): string {
  const direct =
    CATEGORY_ICONS[normalizeKey(displayLabel)] ??
    CATEGORY_ICONS[normalizedDisplay] ??
    CATEGORY_ICONS[normalizeKey(rawCategory)];
  if (direct) return direct;
  // Per-parent fallback: test the full raw eBay path (carries parent segments).
  for (const [pattern, icon] of PARENT_FALLBACK_ICONS) {
    if (pattern.test(rawCategory) || pattern.test(displayLabel)) return icon;
  }
  return '📦';
}

interface GroupedCategory {
  displayLabel: string;
  names: string[]; // the stored categories this card stands for; its page lists the items of all of them
  icon: string;
}

/**
 * Shorter display names for verbose eBay leaf node labels.
 * Keys are the LOWERCASE formatted label (after formatCategoryLabel).
 */
const DISPLAY_NAME_OVERRIDES: Record<string, string> = {
  'coins & paper money': 'Coins & Currency', // one card with the coin series, which opens all of it too
  'comics & graphic novels': 'Comics',
  'action figures & accessories': 'Action Figures',
  'diecast & toy vehicles': 'Toy Vehicles',
  'board & traditional games': 'Board Games',
  'silverware & flatware': 'Flatware',
  'glasses & drinkware': 'Glassware',
  'dishes & serving dishes': 'Dishware',
  'small kitchen appliances': 'Kitchen Appliances',
  'cameras & photography': 'Cameras',
  'fine art photography': 'Art Photography',
  'exercise & fitness': 'Fitness',
  'camping & hiking': 'Camping',
  'camping & outdoor': 'Outdoors',
  'necklaces & pendants': 'Necklaces',
  'purses & handbags': 'Handbags',
  'caps & hats': 'Hats',
  'coats & jackets': 'Outerwear',
  'vintage & antique toys': 'Vintage Toys',
  'brooches & pins': 'Brooches',
  'porcelain figurines': 'Figurines',
  'ceramic figurines': 'Figurines',
  'glass figurines': 'Figurines',
  'golf clubs': 'Golf',
  'skiing & snowboarding': 'Ski & Snow',
  'window treatments': 'Curtains',
  'sports trading cards': 'Sports Cards',
  'non-sport trading cards': 'Trading Cards',
  'ccg individual cards': 'Card Games',
  'ccg sets & collections': 'Card Sets',
  'manga & anime': 'Manga',
  'music memorabilia': 'Music Merch',
  'vintage electronics': 'Vintage Electronics',
  'military surplus': 'Military',
  'art supplies': 'Art Supplies',
  'craft supplies': 'Crafts',
  'scientific instruments': 'Scientific',
  'antique maps': 'Antique Maps',
  'picture frames': 'Frames',
  'light fixtures': 'Lighting',
  'outdoor décor': 'Outdoor Décor',
  'bedroom furniture': 'Bedroom',
  'dining furniture': 'Dining',
  'outdoor furniture': 'Outdoor Furniture',
  'patio furniture': 'Patio',
  'hardcover books': 'Books',
  'paperback books': 'Books',
  'fiction books': 'Fiction',
  'children\'s books': "Kids' Books",
  "men's clothing": "Men's Clothing",
  "women's clothing": "Women's Clothing",
  "children's clothing": "Kids' Clothing",
  "kids' clothing": "Kids' Clothing",
  "men's shoes": "Men's Shoes",
  "women's shoes": "Women's Shoes",
};


interface Props {
  initialData?: { categories: Record<string, number> };
}

const CategoriesIndexPage = ({ initialData }: Props) => {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['item-categories'],
    queryFn: async () => {
      const res = await api.get('/items/categories');
      return res.data as { categories: Record<string, number> };
    },
    staleTime: 5 * 60_000,
    // SSG: seed the cache with server-fetched data so Google crawls real content.
    // TanStack Query treats initialData as already-fresh (uses staleTime).
    initialData,
  });

  // M-008 + L-003: Dedupe identical leaf names (case/whitespace) and roll up
  // hyper-specific numismatic/grading labels under a "Coins & Currency" parent.
  // Group by a normalized key and keep a clean display label. The card counts and
  // opens every stored category of its group.
  const grouped = new Map<string, GroupedCategory>();

  if (data) {
    for (const rawCat of Object.keys(data.categories)) {
      const label = formatCategoryLabel(rawCat);
      const normalizedLabel = normalizeKey(label);
      // Apply display-name override, then check for numismatic rollup (L-003).
      const overridden = DISPLAY_NAME_OVERRIDES[normalizedLabel] ?? label;
      const rolledUp = rollupLabel(rawCat, overridden);
      const displayLabel = rolledUp ?? overridden;
      const groupKey = normalizeKey(displayLabel);
      // A rolled-up card's page carries the parent's name; where the coin series are filed follows it
      const names = rolledUp ? [rolledUp, coinsPath(rawCat) ?? rawCat] : [rawCat];

      const existing = grouped.get(groupKey);
      if (existing) {
        // M-008: identical leaf names (case/whitespace) merge into one card.
        existing.names.push(...names);
      } else {
        grouped.set(groupKey, {
          displayLabel,
          names,
          icon: resolveIcon(displayLabel, groupKey, rawCat),
        });
      }
    }
  }

  // Each count is what the card's page lists. Sorted so most-stocked categories appear first.
  const stored = Object.entries(data?.categories ?? {}).map(([name, count]) => ({ name, count }));
  const entries = Array.from(grouped.values())
    .map(({ displayLabel, names, icon }) => ({
      displayLabel,
      icon,
      count: countInCategory(stored, ...names),
      href: categoryHref(names[0], ...names.slice(1)),
    }))
    .sort((a, b) => b.count - a.count);

  return (
    <>
      <Head>
        <title>Browse by Category. FindA.Sale</title>
        <meta
          name="description"
          content="Shop antiques, furniture, jewelry, tools, collectibles, and more from auctions and yard sales near you."
        />
        <meta property="og:title" content="Browse by Category. FindA.Sale" />
        <meta
          property="og:description"
          content="Shop antiques, furniture, jewelry, tools, collectibles, and more from auctions and yard sales near you."
        />
        <meta property="og:url" content="https://finda.sale/categories" />
        <meta property="og:image" content="https://finda.sale/og-image.png" />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: jsonLdSafe({
              '@context': 'https://schema.org',
              '@type': 'CollectionPage',
              name: 'Browse by Category',
              description: 'Shop antiques, furniture, jewelry, tools, collectibles, and more from auctions and yard sales near you.',
              url: 'https://finda.sale/categories',
            }),
          }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: jsonLdSafe({
              '@context': 'https://schema.org',
              '@type': 'BreadcrumbList',
              itemListElement: [
                {
                  '@type': 'ListItem',
                  position: 1,
                  name: 'Home',
                  item: 'https://finda.sale',
                },
                {
                  '@type': 'ListItem',
                  position: 2,
                  name: 'Categories',
                  item: 'https://finda.sale/categories',
                },
              ],
            }),
          }}
        />
      </Head>

      <main className="container mx-auto px-4 py-8">
        {/* Breadcrumb */}
        <nav className="text-sm text-warm-500 mb-6 flex items-center gap-2">
          <Link href="/" className="hover:text-amber-600">
            Home
          </Link>
          <span>›</span>
          <span className="text-warm-900 dark:text-warm-100 font-medium">Categories</span>
        </nav>

        <h1 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-2">Browse by Category</h1>
        <p className="text-warm-500 dark:text-warm-400 mb-8">
          Find what you're looking for across all active sales.
        </p>

        {isLoading ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
            {Array.from({ length: 12 }).map((_, i) => (
              <div key={i} className="bg-white dark:bg-gray-800 rounded-xl p-6 animate-pulse">
                <div className="w-10 h-10 bg-warm-200 rounded-full mb-3" />
                <div className="h-4 bg-warm-200 rounded w-2/3 mb-2" />
                <div className="h-3 bg-warm-200 rounded w-1/3" />
              </div>
            ))}
          </div>
        ) : isError ? (
          <div className="text-center py-16">
            <p className="text-5xl mb-4">😕</p>
            <p className="text-warm-700 dark:text-warm-300 text-lg mb-4">Failed to load categories.</p>
            <Link
              href="/"
              className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-6 rounded-lg transition-colors"
            >
              Browse All Sales
            </Link>
          </div>
        ) : entries.length === 0 ? (
          <div className="text-center py-16">
            <p className="text-5xl mb-4">📦</p>
            <h3 className="text-xl font-semibold text-warm-900 dark:text-warm-100 mb-2">No items listed yet</h3>
            <p className="text-warm-600 dark:text-warm-400 mb-6">
              Check back soon. New sales go live every week.
            </p>
            <Link
              href="/"
              className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-6 rounded-lg transition-colors"
            >
              Browse All Sales
            </Link>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
            {entries.map(({ displayLabel, count, href, icon }) => (
              <Link
                key={displayLabel}
                href={href}
                className="bg-white dark:bg-gray-800 rounded-xl p-6 shadow-sm hover:shadow-md transition-shadow flex flex-col items-start gap-2 border border-warm-100 hover:border-amber-200"
              >
                <span className="text-3xl" role="img" aria-label={displayLabel}>
                  {icon}
                </span>
                <span className="font-semibold text-warm-900 dark:text-warm-100 text-base">{displayLabel}</span>
                <span className="text-sm text-warm-500 dark:text-warm-400">
                  {count.toLocaleString()} item{count !== 1 ? 's' : ''}
                </span>
              </Link>
            ))}
          </div>
        )}
      </main>
    </>
  );
};

export default CategoriesIndexPage;

export const getStaticProps: GetStaticProps<Props> = async () => {
  try {
    // Use backend URL directly — avoids double-hop through Next.js API routes at build time.
    const apiBaseUrl =
      process.env.NEXT_PUBLIC_API_URL ||
      process.env.INTERNAL_API_URL ||
      'http://localhost:4000/api';
    const res = await serverFetch(`${apiBaseUrl}/items/categories`);
    if (!res.ok) throw new Error(`/items/categories returned ${res.status}`);
    const data = (await res.json()) as { categories: Record<string, number> };
    return {
      props: { initialData: data },
      revalidate: 21600, // ISR: 6h (widened from 1h 2026-07-27 -- Fluid Active CPU reduction; this page only shows category names + aggregate item counts, not individual item listings, so a few hours of staleness on a count is imperceptible to users)
    };
  } catch (err) {
    console.error('[categories/index] getStaticProps error:', err);
    // Graceful fallback: serve page without pre-rendered data; client hydrates.
    return {
      props: {},
      revalidate: 300, // retry after error
    };
  }
};
