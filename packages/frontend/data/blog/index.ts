export interface BlogPost {
  slug: string;
  title: string;
  metaDescription: string;
  publishDate: string;
  updatedDate?: string;
  category: 'tips' | 'guides' | 'news' | 'how-to';
  excerpt: string;
  readingTimeMinutes: number;
  body: string;
}

import { postA } from './posts/estate-sale-software-built-for-buyers-not-organizers';
import { postB } from './posts/hidden-cost-estate-sale-patchwork-workflow';
import { postC } from './posts/estate-sale-photos-value-cataloging-tips';
import { postD } from './posts/ai-estate-sale-cataloging-what-actually-matters';
import { postE } from './posts/estate-sale-organizer-revenue-digital-tools-data';
import { postF } from './posts/estate-sale-listing-page-convert-ad-traffic';
import { postG } from './posts/estate-sale-buyer-discovery-vs-organizer-tools';
import { postH } from './posts/free-estate-sale-cataloging-software-estimint-alternative';
import { postI } from './posts/digital-buyers-expect-more-than-a-listing';
import { postJ } from './posts/when-buyers-browse-free-what-makes-managed-sale-worth-it';
import { postK } from './posts/state-of-secondary-sales-in-america-2026';
import { postL } from './posts/when-estate-sales-and-yard-sales-actually-happen';
import { postM } from './posts/estate-sale-company-density-us-cities';
import { postN } from './posts/why-cant-i-just-sell-it-myself';
import { postO } from './posts/what-sells-collectibles-military-sports-memorabilia';
import { postP } from './posts/cataloging-solved-discovery-isnt';
import { postQ } from './posts/payment-convenience-table-stakes';
import { postR } from './posts/sale-webpage-vs-buyer-discovery';
import { postS } from './posts/what-a-30-percent-commission-actually-costs-you';
import { postT } from './posts/facebook-marketplace-listings-auto-renew';
import { postU } from './posts/estate-sale-industry-is-majority-women-led';
import { postV } from './posts/shipping-rates-refreshed-camera-guide-social-ready';
import { postW } from './posts/do-you-owe-sales-tax-on-estate-sale-yard-sale';
import { postX } from './posts/staff-discounts-and-discogs-listing-push';
import { postY } from './posts/designer-piece-or-just-old-furniture-2026';
import { postZ } from './posts/two-apps-partnering-still-two-logins';
import { postAA } from './posts/sale-item-caps-cataloging-software-tiers';
import { postAB } from './posts/what-organizers-spend-to-get-found';
import { postAC } from './posts/cataloging-is-getting-cheaper-discovery-still-isnt';
import { postAD } from './posts/that-free-cataloging-tool-has-a-30-day-clock';
import { postAE } from './posts/vinted-home-goods-category-why-a-sale-day-still-wins';
import { postAF } from './posts/flat-cataloging-fee-same-bill-slow-sale-or-big-one';
import { postAG } from './posts/timed-online-auction-reserves-soft-close-bidder-trust';
import { postAH } from './posts/flea-market-booth-and-market-operator-setup-guide';
import { postAI } from './posts/consignment-splits-statements-unsold-items-guide';
import { postAJ } from './posts/buyers-skip-sales-with-too-few-photos';
import { postAK } from './posts/buyers-dont-want-ai-perfect-photos';
import { postAL } from './posts/sticky-note-checkout-is-a-theft-blind-spot';
import { postAM } from './posts/handwritten-price-tags-cause-checkout-disputes';
import { postAN } from './posts/whats-included-shouldnt-be-a-guessing-game';
import { postAO } from './posts/why-buyers-blacklist-sales-pricing-transparency';
import { postAP } from './posts/the-list-at-the-door-is-costing-you-buyers';
import { postAQ } from './posts/what-a-free-sale-finder-app-actually-gives-you';

export const posts: BlogPost[] = [postA, postB, postC, postD, postE, postF, postG, postH, postI, postJ, postK, postL, postM, postN, postO, postP, postQ, postR, postS, postT, postU, postV, postW, postX, postY, postZ, postAA, postAB, postAC, postAD, postAE, postAF, postAG, postAH, postAI, postAJ, postAK, postAL, postAM, postAN, postAO, postAP, postAQ];

// Today's date (YYYY-MM-DD) in America/New_York. Date-only comparison, so a post
// dated D goes live at 00:00 Eastern on D.
function todayEastern(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

// A post is public only once its publishDate has arrived (future-dated = scheduled).
export function isPublished(p: BlogPost, now: Date = new Date()): boolean {
  return p.publishDate.slice(0, 10) <= todayEastern(now);
}

// All posts that are currently public. Use this everywhere posts are listed or rendered.
export function publishedPosts(now: Date = new Date()): BlogPost[] {
  return posts.filter((p) => isPublished(p, now));
}

// Returns the post only if it exists AND is published.
export function getPostBySlug(slug: string): BlogPost | undefined {
  return posts.find((p) => p.slug === slug && isPublished(p));
}

// Raw lookup ignoring publish date (to distinguish scheduled from nonexistent).
export function getPostBySlugAny(slug: string): BlogPost | undefined {
  return posts.find((p) => p.slug === slug);
}
