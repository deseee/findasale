/**
 * CA7: Expanded FAQ Page
 * Shopper + Organizer tabs, comprehensive Q&As.
 */

import React, { useState } from 'react';
import { jsonLdSafe } from '@/lib/jsonLdSafe';
import { faqAnswerText } from '../lib/faqText';
import Head from 'next/head';
import Link from 'next/link';
import { auctionWorkedExample, describeInclusiveRates, MINIMUM_TRANSACTION_FEE_LABEL } from '../lib/platformFees';


// Fee figures come from lib/platformFees so this page cannot drift from the real rates.
const FEE_SIMPLE = describeInclusiveRates('SIMPLE');
const FEE_PRO = describeInclusiveRates('PRO');
const AUCTION_EX = auctionWorkedExample(200, 'SIMPLE');

interface FAQItem {
  question: string;
  answer: React.ReactNode;
}

const shopperFAQs: FAQItem[] = [
  // Discovery - First-time user questions
  {
    question: 'How do I find sales near me?',
    answer: (
      <>
        Open the FindA.Sale app and use the map or search feature. Sales are sorted by proximity to
        your location by default. You can also filter by sale type, date range,
        or search for specific items or locations. Follow your favorite organizers to get notified
        when they post new sales.
      </>
    ),
  },
  {
    question: 'How do I follow an organizer?',
    answer: (
      <>
        On any sale detail page, click <strong>Follow</strong> to stay connected to that organizer.
        You'll receive notifications when they create new sales, and their listings appear first in
        your search results. Manage followed organizers in your account preferences.
      </>
    ),
  },
  {
    question: 'How do push notifications work?',
    answer: (
      <>
        Enable notifications in your account settings to get alerted when sales you're watching are
        about to start, when popular items are running low, or when organizers you follow post new
        sales. Toggle notifications on or off at any time, or customize which types of alerts you receive.
      </>
    ),
  },
  // Browsing and searching
  {
    question: 'How do I search for specific items?',
    answer: (
      <>
        Use the search bar to type what you're looking for, "vintage lamps," "oak furniture," "comic books," etc.
        Results show all matching items across current and upcoming sales in your area. Browse by
        category or use tags to narrow results further.
      </>
    ),
  },
  {
    question: 'What is a Condition Rating?',
    answer: (
      <>
        Every item on FindA.Sale lists a condition so you know what to expect before you visit:
        <ul className="mt-2 ml-4 space-y-1">
          <li><strong>New</strong>. Never used. Unopened, or with its original tags or packaging.</li>
          <li><strong>Used</strong>. Owned and used. The organizer also grades the wear from A to D. <strong>A</strong> is excellent (looks close to new). <strong>B</strong> is very good (light, normal wear). <strong>C</strong> is good (noticeable wear, still works). <strong>D</strong> is acceptable (heavy wear or damage, but still usable).</li>
          <li><strong>Refurbished</strong>. Restored to working order.</li>
          <li><strong>Parts / Repair</strong>. Doesn't work, is incomplete, or is untested. Sold as is, for parts or repair. Inspect carefully before you buy.</li>
        </ul>
        <p className="mt-2">Trading cards use the card scale instead: NM (Near Mint), LP (Lightly Played), MP (Moderately Played), HP (Heavily Played) and DMG (Damaged).</p>
        <p className="mt-2">If an item is also listed on eBay, buyers there see grades A and B as Very Good, C as Good and D as Acceptable.</p>
      </>
    ),
  },
  {
    question: 'Who decides the condition rating?',
    answer: (
      <>
        The sale organizer or item seller sets the condition rating based on their professional assessment. If you have questions about a specific item's condition, you can contact the organizer directly through the item's listing to ask for additional photos or details.
      </>
    ),
  },
  {
    question: 'Can I dispute a condition rating?',
    answer: (
      <>
        If you believe an item's condition is misrepresented, contact the organizer directly through the item's listing. They may provide additional photos or clarifications. If you purchased an item and it arrives in worse condition than described, check the organizer's return and refund policy. Most provide a grace period for inspection after pickup or delivery.
      </>
    ),
  },
  {
    question: 'What do item rarity tiers mean?',
    answer: (
      <>
        Every item on FindA.Sale is automatically assigned a rarity tier based on its category, condition, estimated value, and our Smart Pricing analysis:
        <ul className="mt-2 ml-4 space-y-1">
          <li><strong>Common</strong>. Everyday household items, standard furniture, common clothing</li>
          <li><strong>Uncommon</strong>. Quality pieces with good condition ratings, desirable but not rare</li>
          <li><strong>Rare</strong>. Vintage, collectible, or high-value items that don't come up often</li>
          <li><strong>Legendary</strong>. Museum-quality, one-of-a-kind, or exceptionally rare finds</li>
        </ul>
        Higher rarity items are surfaced in the <strong>Rare Finds</strong> feed available to Hunt Pass subscribers. Rarity is set automatically. An organizer can also mark a special item Legendary, and it then counts as Legendary everywhere.
      </>
    ),
  },
  {
    question: 'What is the Rare Finds feed?',
    answer: (
      <>
        Rare Finds is a curated feed exclusively for Hunt Pass subscribers that shows RARE and LEGENDARY items from sales in your area. Hunt Pass members see Legendary items 12 hours early, before the general public. It's the best way to stay ahead of serious competition on the finds that matter most.
      </>
    ),
  },
  // At the sale - Holds and special features
  {
    question: 'What is a Hold or Reservation?',
    answer: (
      <>
        A hold lets you request that an item be set aside for you until the sale opens. The organizer
        can accept or decline your request. Holds are useful for high-value or popular items you want
        to secure before opening day. Accepted holds are marked on the item listing.
      </>
    ),
  },
  {
    question: 'How do I cancel a hold?',
    answer: (
      <>
        Holds you've placed on items can be cancelled from your account under <strong>Account → Holds</strong>. Find the item, click <strong>Cancel Hold</strong>, and the item is released back to Available status. Note that organizers can also cancel holds. You'll be notified if that happens.
      </>
    ),
  },
  {
    question: 'What is a Treasure Hunt scan and how do QR codes work?',
    answer: (
      <>
        Each item at a participating sale has a QR sticker printed by the organizer. Scan an item's QR code at the sale to pull up its full listing Price, condition, description, and photos right on your phone. Scanning is a quick way to verify details before you buy, and organizers use it to streamline checkout at the event.
      </>
    ),
  },
  {
    question: 'What is a Bounty?',
    answer: (
      <>
        A Bounty is a request you post for a specific item you've been hunting for. Describe what you're looking for, "vintage Danish modern dining table," "1960s Pyrex set in pink". And participating organizers can match and fulfill your request if they come across it. You get notified when a match is found. It's a way to turn passive hunting into active discovery.
      </>
    ),
  },
  {
    question: 'What are Flash Deals?',
    answer: (
      <>
        Flash Deals are time-limited discounts posted by organizers. Usually on the last day of a sale when they want to move remaining inventory fast. Standard users are notified when a Flash Deal goes live. Hunt Pass subscribers are notified 6 hours early, giving them first access to the best deals before the crowd.
      </>
    ),
  },
  {
    question: 'How does bidding on auction items work?',
    answer: (
      <>
        In an auction, items go to the highest bidder. Place a bid, and if someone outbids you,
        you'll receive a notification. Bidding continues until the auction end time. The highest bid
        at closing wins. Auction end times are clearly marked so you always know the deadline.
        <br /><br />
        Winning bids carry a <strong>buyer&apos;s premium</strong> added at checkout, so plan your
        maximum bid around it. It is a flat <strong>5%</strong> set by FindA.Sale, the same on every auction, and
        it is shown on the sale page and on every bid form before you bid.
        Win at $200 and you pay $210.
      </>
    ),
  },
  {
    question: 'What is the buyer\'s premium?',
    answer: (
      <>
        On auction items only, the winning bidder pays a <strong>buyer&apos;s premium</strong> on top of
        the winning bid. It is <strong>5%</strong>, set by FindA.Sale and the same on every auction. It is
        shown on the sale page and on the bid form before you bid, itemized at checkout, and you confirm
        it before paying. A $200 winning bid comes to <strong>$210.00</strong>: $200 to the
        organizer&apos;s sale total, $10 buyer&apos;s premium. Some organizers choose to absorb the
        premium themselves, in which case you pay exactly your bid and the checkout says so.
        <br /><br />
        Fixed-price items have no buyer&apos;s premium. You pay the listed price plus shipping if you
        choose it.
      </>
    ),
  },
  // Buying and checkout
  {
    question: 'How do I complete a purchase?',
    answer: (
      <>
        Click <strong>Buy Now</strong> on any item, review your order, and complete checkout with your
        card. Once payment goes through, the item is marked sold and you'll receive a
        confirmation. Coordinate pickup directly with the organizer. Their contact info is on the sale page.
      </>
    ),
  },
  {
    question: 'What payment methods are accepted?',
    answer: (
      <>
        FindA.Sale accepts all major credit and debit cards (Visa, Mastercard, American Express,
        Discover) for online purchases. Cash and other payment methods are handled at the sale location
        using the FindA.Sale Point of Sale platform.
      </>
    ),
  },
  // After purchase - Issues and communication
  {
    question: 'How do I contact an organizer?',
    answer: (
      <>
        Click the organizer's name on the sale page to open their profile, then click <strong>Message</strong> to
        send a direct message. Most organizers respond within a few hours.
      </>
    ),
  },
  {
    question: 'What is the return and refund policy?',
    answer: (
      <>
        Secondhand sale items are generally sold as-is. If an item arrives damaged or doesn't match its
        description, contact the organizer immediately with photos. You can also choose{' '}
        <strong>Request Return</strong> on the receipt in{' '}
        <Link href="/shopper/history?view=receipts" className="text-amber-600 hover:underline">your purchase history</Link>{' '}
        until 48 hours after the sale ends, or 48 hours after you pay if the sale had already ended. From a storefront that is
        always open you have 30 days from your payment. The organizer approves or declines the request, and makes any refund themselves, at their discretion. If you can't resolve the issue, contact{' '}
        <Link href="/contact" className="text-amber-600 hover:underline">our support team</Link> for assistance.
        All refunds are returned to your original payment method.
      </>
    ),
  },
  {
    question: 'How do I report a problem with an item?',
    answer: (
      <>
        Contact the organizer directly through the messaging system with photos of the issue. If the
        organizer doesn't respond, reach out to{' '}
        <Link href="/contact" className="text-amber-600 hover:underline">FindA.Sale support</Link> and
        we'll help mediate.
      </>
    ),
  },
  // Loyalty and rewards - Engagement features
  {
    question: 'What is the Explorer\'s Guild?',
    answer: (
      <>
        The Explorer's Guild is our loyalty rewards program. You earn Guild XP by visiting sales, making purchases, posting hauls, completing seasonal challenges, and more. And you progress through five ranks: Initiate, Scout, Ranger, Sage, and Grandmaster. Each rank unlocks perks like longer hold times, earlier access to listings, and exclusive cosmetics. See the full XP table and rank perks in <Link href="/shopper/guild-primer" className="text-amber-600 hover:underline">the Explorer's Guild walkthrough</Link>.
      </>
    ),
  },
  {
    question: 'How do I earn XP?',
    answer: (
      <>
        XP comes from a wide range of activities. Visiting sales, making purchases, winning auctions, posting hauls, leaving item reviews, fulfilling bounties, completing Treasure Trails, referring friends, daily streaks, seasonal challenges, and more. Hunt Pass subscribers earn 1.5× XP on almost every action. The complete table of XP values per action lives in <Link href="/shopper/guild-primer" className="text-amber-600 hover:underline">the Guild walkthrough</Link> under "How to Earn XP".
      </>
    ),
  },
  {
    question: 'What are Explorer\'s Guild ranks and what do I unlock at each level?',
    answer: (
      <>
        There are five ranks. Each unlocks longer hold times, earlier access to high-value items, and additional perks:
        <ul className="mt-2 ml-4 space-y-1">
          <li><strong>Initiate</strong>, 0 XP (everyone starts here)</li>
          <li><strong>Scout</strong>, 500 XP</li>
          <li><strong>Ranger</strong>, 2,000 XP</li>
          <li><strong>Sage</strong>, 5,000 XP</li>
          <li><strong>Grandmaster</strong>, 12,000 XP</li>
        </ul>
        Full perk lists per rank live in <Link href="/shopper/guild-primer" className="text-amber-600 hover:underline">the Guild walkthrough</Link> under "The Rank Journey".
      </>
    ),
  },
  {
    question: 'What happens to my rank each year?',
    answer: (
      <>
        Nothing. You keep your rank and your XP on January 1st. A rank you have reached is yours to keep, and spending XP lowers your balance, not your rank. The one exception is XP from a purchase that is refunded or charged back: that XP goes back, and so does a rank that only it reached. What starts over on January 1st (UTC) is the season board in the <Link href="/shopper/hall-of-fame" className="text-amber-600 hover:underline">Hall of Fame</Link>, which ranks Sage and Grandmaster members by the XP they earn that year. Reaching <strong>Grandmaster</strong> includes Hunt Pass free. The pass lasts as long as the rank, so there is nothing to renew or to re-qualify for. If you already pay for Hunt Pass, that paid subscription keeps renewing until you cancel it on the Hunt Pass page.
      </>
    ),
  },
  {
    question: 'What can I spend my XP on?',
    answer: (
      <>
        XP is spendable currency. You can redeem it for cosmetics (custom username colors, frame badges, profile showcase slots), gameplay boosts (Rarity Boost, Haul Visibility Boost, Wishlist Notification Boost), shopper coupons, a Hunt Pass discount, and organizer features (Sale Bump, Event Sponsorship, Treasure Trail Sponsor). Live prices and availability are at the <Link href="/coupons" className="text-amber-600 hover:underline">XP Store</Link>; the full catalog with rank requirements is in <Link href="/shopper/guild-primer" className="text-amber-600 hover:underline">the Guild walkthrough</Link> under "Spend Your XP".
      </>
    ),
  },
  {
    question: 'What is Hunt Pass?',
    answer: (
      <>
        Hunt Pass is the competitive layer on top of the Explorer's Guild. For $4.99/month (included free with Grandmaster rank) you get a 1.5× XP multiplier on almost every action, 12-hour early access to Legendary items, seasonal challenge access with exclusive cosmetics, and the ability to create your own Treasure Trails. Learn more on the <Link href="/shopper/hunt-pass" className="text-amber-600 hover:underline">Hunt Pass page</Link>.
      </>
    ),
  },
  {
    question: 'What are seasonal challenges?',
    answer: (
      <>
        Each season brings a themed adventure with challenges, exclusive cosmetics, and a fresh leaderboard: Spring Refresh (March to May), Summer Clearance Chase (June to August), Fall Harvest Hunt (September to November), and Holiday Treasure Hunt (December to February). Hunt Pass subscribers get challenge access included; everyone else can buy a season pass for 250 XP (or $2.50). Details are in <Link href="/shopper/guild-primer" className="text-amber-600 hover:underline">the Guild walkthrough</Link> under "Seasonal Adventures".
      </>
    ),
  },
  {
    question: 'What are Treasure Trails?',
    answer: (
      <>
        Treasure Trails are curated multi-stop local experiences. For example, a Saturday morning hitting a yard sale, a flea market, and a scenic café on the way home. You check in at each stop and earn a tiered completion bonus (40 XP for 3 stops, scaling up to 80 XP for 7+ stops) when you finish. Trail access scales with rank: Ranger gets 3 per week, Sage gets unlimited. Hunt Pass subscribers can create and share their own trails. Full XP details are in <Link href="/shopper/guild-primer" className="text-amber-600 hover:underline">the Guild walkthrough</Link>.
      </>
    ),
  },
  // Community features
  {
    question: 'What are Crowd Appraisals?',
    answer: (
      <>
        Crowd Appraisals let the FindA.Sale community weigh in on an item's estimated value. When a buyer or organizer marks an item for appraisal, community members with Scout rank or above can submit their valuation. The community votes on submissions, and the requester picks the appraisal they find most useful. Submitting earns XP. And if yours is selected, you earn a significant XP bonus. It's a way for experienced collectors to share their knowledge and get recognized for it.
      </>
    ),
  },
  {
    question: 'What is the Loot Legend?',
    answer: (
      <>
        The Loot Legend is your personal collection showcase. Every notable purchase, earned badge, and completed challenge adds to it. You can make your Loot Legend public so other collectors can see your best finds, or keep it private. It's your FindA.Sale identity. A record of your collecting history.
      </>
    ),
  },
];

const organizerFAQs: FAQItem[] = [
  {
    question: 'What\'s the difference between SIMPLE, PRO, and TEAMS?',
    answer: (
      <>
        SIMPLE is free. You get everything you need to run one sale at a time with unlimited items, and from your second sale you can add an optional $9.99 upgrade to one sale for 10 photos per item, 500 auto tags, the Flip Report and the Virtual Queue. PRO ($29/month) runs up to 3 sales at once and unlocks bulk operations, analytics, export tools, and more.
        TEAMS ($79/month) has no limit on sales at once and adds multi-user workspaces with roles and permissions and the Command Center for organizations that run sales together.
      </>
    ),
  },
  {
    question: 'How does buying work for shoppers?',
    answer: (
      <>
        Shoppers browse sales on the{' '}
        <Link href="/" className="text-amber-600 hover:underline">homepage</Link> or map,
        click into any sale to see items, then click <strong>Buy Now</strong> and complete checkout.
        Once paid, the item is marked sold and they receive a confirmation. They coordinate
        pickup directly with you. Or select from available pickup times if you enable them.
      </>
    ),
  },
  {
    question: 'How do I get paid?',
    answer: (
      <>
        Organizers receive payouts via <strong>Square</strong>. Before your sale goes live,
        visit <Link href="/organizer/settings" className="text-amber-600 hover:underline">Settings &rarr; Payments</Link> and
        click <strong>Connect Square</strong> to link your account. Once connected, your share
        of each completed sale is deposited to your bank account on a weekly schedule.
      </>
    ),
  },
  {
    question: 'What is the platform fee?',
    answer: (
      <>
        FindA.Sale charges one inclusive platform fee on every completed purchase, regardless of sale
        type (fixed-price or auction). Sales paid on the FindA.Sale website or rung up on the FindA.Sale POS, including cash, Venmo, and Zelle, carry the platform fee. Sales made outside FindA.Sale carry no fee, even if you mark the item sold here to keep your inventory accurate. Card processing is included, so there is no separate processing
        charge. SIMPLE pays {FEE_SIMPLE}. PRO and TEAMS pay {FEE_PRO}. There is a{' '}
        {MINIMUM_TRANSACTION_FEE_LABEL} minimum per card transaction. Upgrading your plan also unlocks tools
        like bulk operations, discount rules, and staff accounts.
        <br /><br />
        Auctions add a second, separate fee that the <em>winning bidder</em> pays, not you: a{' '}
        <strong>buyer&apos;s premium</strong> on top of the winning bid, a flat <strong>5%</strong> set by
        FindA.Sale. It is not something you configure, and it does not change your platform fee. On a $
        {AUCTION_EX.bid} winning bid at the SIMPLE online rate, the buyer pays ${AUCTION_EX.buyerTotal.toFixed(2)},
        your platform fee is ${AUCTION_EX.fee.toFixed(2)}, and you receive ${AUCTION_EX.net.toFixed(2)}. If you
        would rather your winner paid exactly their bid,
        turn on &ldquo;Cover the buyer&apos;s premium&rdquo; and it comes out of your payout instead.
      </>
    ),
  },
  {
    question: 'How do I test my payment setup before my sale starts?',
    answer: (
      <>
        Go to <Link href="/organizer/settings" className="text-amber-600 hover:underline">Settings &rarr; Payments</Link> and
        confirm you see a green &ldquo;Square Connected&rdquo; status with no setup banners. That connection
        is what actually determines whether card payments and payouts work on sale day.
        <br /><br />
        Then open your <Link href="/organizer/pos" className="text-amber-600 hover:underline">POS page</Link> and
        walk through it once: search for an item, add it to the cart, and confirm prices and the checkout
        screen look right. If your sale uses self-checkout QR codes, scan one with your phone to confirm
        it loads correctly.
        <br /><br />
        For the full pre-sale walkthrough and a day-before checklist, see the{' '}
        <Link href="/guide#before-you-go-live" className="text-amber-600 hover:underline">Before You Go Live</Link>{' '}
        section of the Organizer Guide.
        <br /><br />
        <strong>Common reasons something doesn't go through:</strong> your Square account isn't fully
        connected yet (check{' '}
        <Link href="/organizer/settings" className="text-amber-600 hover:underline">Settings &rarr; Payments</Link>),
        your sale isn't published yet, or no items have been added. Still stuck? Contact support with
        your sale name and we'll help you get sorted before opening day.
      </>
    ),
  },
  {
    question: 'How do Auto Tags work?',
    answer: (
      <>
        After you upload a photo, our system analyzes the image and suggests
        a title, description, category, and tags. You review each suggestion and apply, edit, or dismiss
        as you see fit. Auto Tags saves time on the first draft. You stay in control of the final listing.
      </>
    ),
  },
  {
    question: 'How does Rapid Capture work?',
    answer: (
      <>
        Open your sale and tap the ⚡ icon in the photo controls. You'll enter rapid-fire camera mode. Photograph items one after another without stopping. Our system analyzes each photo as you go. When you're done, you'll review Auto Tag suggestions (title, description, category, tags) for all captured items in a batch on the Review page. Approve, edit, or dismiss each one and publish. This is the fastest way to get a large inventory online. Many organizers photograph 100+ items in under 30 minutes.
      </>
    ),
  },
  {
    question: 'Can I edit my sale or items after going live?',
    answer: (
      <>
        Yes. Visit your <Link href="/organizer/dashboard" className="text-amber-600 hover:underline">dashboard</Link>,
        click a sale, then click <strong>Edit</strong> to update pricing, descriptions, photos, tags,
        and more. You can edit at any time. Before, during, or after the sale.
      </>
    ),
  },
  {
    question: 'What\'s the difference between item status (Available / Sold / Unavailable) and draft status (Draft / Published)?',
    answer: (
      <>
        These are two separate controls that often get confused.
        <ul className="mt-2 ml-4 space-y-1">
          <li><strong>Draft status</strong> controls whether shoppers can see the item at all. A Draft item is invisible to shoppers. A Published item is visible.</li>
          <li><strong>Item status</strong> controls what shoppers can do with a visible item. Available = purchasable. Sold = sold, display only. Unavailable = visible but temporarily not for sale.</li>
        </ul>
        So: Published + Available = shoppers can buy it. Published + Unavailable = shoppers can see it but can't purchase. Draft = shoppers can't see it at all, regardless of status.
      </>
    ),
  },
  {
    question: 'How do I run an auction sale?',
    answer: (
      <>
        When creating your sale, enable the <strong>Auction</strong> option. Then, for each item you
        want to auction, mark it as an auction item and set a starting bid. Bidding is live. Shoppers
        see real-time bids. At the end time you set, the highest bidder wins and payment is processed
        automatically. Your standard platform fee applies ({FEE_SIMPLE} on SIMPLE, {FEE_PRO} on PRO and TEAMS, card processing included). The
        winning bidder separately pays a flat 5% buyer&apos;s premium on top of their bid, set by
        FindA.Sale. It is disclosed to them before they bid and again at checkout.
      </>
    ),
  },
  {
    question: 'What is a QR code and how do I use it?',
    answer: (
      <>
        Every sale gets a unique QR code linking directly to its page. Find it under <strong>Share</strong> on
        your sale detail page. Print it on posters, flyers, or lawn signs. When shoppers scan it with
        their phone camera, they're taken straight to your sale. You can also share the QR image on
        social media for digital promotion.
      </>
    ),
  },
  {
    question: 'What is the Brand Kit?',
    answer: (
      <>
        Brand Kit lets you customize your organizer profile with your logo, colors, custom fonts, banners, and a custom URL. Brand Kit is available on PRO and TEAMS plans.
      </>
    ),
  },
  {
    question: 'How do I use the Print Kit?',
    answer: (
      <>
        From your sale dashboard, click <strong>Print Kit</strong>. You can generate:
        <ul className="mt-2 ml-4 space-y-1">
          <li><strong>Item label stickers</strong>. Avery-format adhesive labels with QR codes for each item (6 per page, 30 per page options). Shoppers scan these at the sale to view item details and price on their phone.</li>
          <li><strong>Price sheet / cheat sheet</strong>. A printed reference grid of all items with prices, useful for you and staff during the sale.</li>
        </ul>
        Print the sticker sheet, cut the labels, and apply them to items before the sale. The QR code links directly to that item's listing.
      </>
    ),
  },
  {
    question: 'How do I manage holds and reservations?',
    answer: (
      <>
        Enable holds in your sale settings under <strong>Allow Holds</strong>. Once enabled, shoppers can request holds from any item detail page. You'll receive a notification for each request. You can accept or decline. Accepted holds are marked on the listing and the hold window is determined by the shopper's Explorer Rank (30–90 minutes depending on rank). Manage all active holds from your sale's <strong>Holds</strong> tab. You can cancel any hold at any time.
      </>
    ),
  },
  {
    question: 'How does in-person / Point of Sale checkout work?',
    answer: (
      <>
        The FindA.Sale POS lets you process sales at the event using your phone or tablet. From your sale dashboard, tap <strong>POS</strong> to open the point-of-sale view. You can search your inventory, add items to a cart, accept payment (card or cash), and mark items sold. All from the same screen. POS transactions sync with your online inventory in real time, so an item sold in person won't show as available online.
      </>
    ),
  },
  {
    question: 'Can I use a physical card reader at my sale?',
    answer: (
      <>
        At your sale, the FindA.Sale POS accepts both cash and card. For card payments, the shopper
        completes their own card entry on their phone through a secure payment link or QR code, so
        nobody needs to type a card into your device. A working internet connection at your venue is
        what makes this possible.
        <br /><br />
        Support for a dedicated physical card reader is under review. If a reader option becomes
        available, it will appear right on your{' '}
        <Link href="/organizer/pos" className="text-amber-600 hover:underline">POS page</Link>. No
        separate setup elsewhere.
      </>
    ),
  },
  {
    question: 'How do I export my inventory?',
    answer: (
      <>
        From your sale dashboard, click <strong>Export</strong> to download a CSV of your full inventory.
        The file includes titles, descriptions, prices, categories, tags, and sold status. Useful for
        accounting, record-keeping, or import into other systems. CSV and marketplace exports (eBay,
        Facebook, Craigslist, EstateSales.net) are included with PRO and TEAMS.
      </>
    ),
  },
  {
    question: 'Do you offer refunds to shoppers?',
    answer: (
      <>
        Shoppers can ask to return an item from their receipt until 48 hours after your sale ends (or after they pay, if
        that is later), or 30 days after they buy from an always-open storefront. You approve or decline each request and make any
        refund yourself. If there's a genuine issue (item not as described, damage, etc.), you can issue a refund directly from your{' '}
        <Link href="/organizer/orders" className="text-amber-600 hover:underline">Orders page</Link>{' '}
        within 30 days of purchase, or within 30 days of approving a return request. Our support team can also help mediate disputes. Contact us at{' '}
        <Link href="/contact" className="text-amber-600 hover:underline">support@finda.sale</Link>.
      </>
    ),
  },
  {
    question: 'What is the Command Center?',
    answer: (
      <>
        The Command Center is a Teams feature that gives you a real-time dashboard across all your active sales. Track items, holds, messages, and performance in one place.
      </>
    ),
  },
  {
    question: 'Can I connect FindA.Sale to Zapier or other apps?',
    answer: (
      <>
        Yes. Go to <strong>Teams → Webhooks</strong> and add your Zapier webhook URL.
        Select which events should trigger your Zap (purchase completed, sale published, auction won, etc.).
        Use Zapier to log sales to Google Sheets, send emails, post to Facebook, and more. See the full
        guide on your{' '}
        <Link href="/organizer/webhooks" className="text-amber-600 hover:underline">Webhooks settings page</Link>.
      </>
    ),
  },
  {
    question: 'How does the feedback and survey system work?',
    answer: (
      <>
        FindA.Sale occasionally prompts users with brief micro-surveys to help you understand shopper experience. These are triggered by real actions (a purchase completed, a hold placed, a sale visited). You can view aggregated feedback signals from your shoppers in your dashboard. To give us feedback about your own organizer experience, use <strong>Settings → Help & Support → Send Feedback</strong>. Feedback is reviewed and prioritized by the team weekly.
      </>
    ),
  },
];

interface FAQAccordionProps {
  faqs: FAQItem[];
}

const FAQAccordion = ({ faqs }: FAQAccordionProps) => {
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);

  return (
    <div className="space-y-3">
      {faqs.map((faq, index) => (
        <div
          key={index}
          className="border border-warm-200 dark:border-gray-700 rounded-lg overflow-hidden hover:shadow-md transition-shadow"
        >
          <button
            onClick={() => setExpandedIndex(expandedIndex === index ? null : index)}
            className="w-full px-6 py-4 flex items-center justify-between hover:bg-warm-50 dark:hover:bg-gray-700 dark:bg-gray-900 focus:outline-none focus:ring-2 focus:ring-amber-300 focus:ring-inset"
            aria-expanded={expandedIndex === index}
          >
            <p className="text-left text-base font-semibold text-warm-900 dark:text-warm-100">{faq.question}</p>
            <span
              className={`ml-4 text-warm-500 dark:text-warm-400 transform transition-transform flex-shrink-0 ${
                expandedIndex === index ? 'rotate-180' : ''
              }`}
              aria-hidden
            >
              ▼
            </span>
          </button>
          {expandedIndex === index && (
            <div className="px-6 py-4 bg-warm-50 dark:bg-gray-900 border-t border-warm-200 dark:border-gray-700 text-warm-700 dark:text-warm-300 leading-relaxed text-sm">
              {faq.answer}
            </div>
          )}
        </div>
      ))}
    </div>
  );
};

type Tab = 'shopper' | 'organizer';

const FAQPage = () => {
  const [tab, setTab] = useState<Tab>('shopper');

  return (
    <>
      <Head>
        <title>FAQ. FindA.Sale</title>
        <meta name="description" content="Frequently asked questions about buying and selling on FindA.Sale, the community resale marketplace." />
        <meta property="og:title" content="FAQ. FindA.Sale" />
        <meta property="og:description" content="Frequently asked questions about buying and selling on FindA.Sale, the community resale marketplace." />
        <meta property="og:url" content="https://finda.sale/faq" />
        <meta property="og:image" content="https://finda.sale/og-image.png" />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: jsonLdSafe({
              '@context': 'https://schema.org',
              '@type': 'FAQPage',
              mainEntity: [
                ...shopperFAQs.slice(0, 5).map((faq) => ({
                  '@type': 'Question',
                  name: faq.question,
                  acceptedAnswer: {
                    '@type': 'Answer',
                    text: faqAnswerText(faq.answer),
                  },
                })),
                ...organizerFAQs.slice(0, 5).map((faq) => ({
                  '@type': 'Question',
                  name: faq.question,
                  acceptedAnswer: {
                    '@type': 'Answer',
                    text: faqAnswerText(faq.answer),
                  },
                })),
              ],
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
                  name: 'FAQ',
                  item: 'https://finda.sale/faq',
                },
              ],
            }),
          }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: jsonLdSafe({
              '@context': 'https://schema.org',
              '@type': 'WebPage',
              name: 'Frequently Asked Questions',
              url: 'https://finda.sale/faq',
              description: 'Comprehensive FAQs for FindA.Sale shoppers and organizers',
              isPartOf: {
                '@type': 'WebSite',
                name: 'FindA.Sale',
                url: 'https://finda.sale'
              }
            }),
          }}
        />
      </Head>

      <div className="min-h-screen bg-white dark:bg-gray-800">
        <div className="max-w-3xl mx-auto px-4 py-12">
          <h1 className="text-4xl font-bold text-warm-900 dark:text-warm-100 mb-2">Frequently Asked Questions</h1>
          <p className="text-warm-500 dark:text-warm-400 mb-8">Find answers for shoppers and organizers below.</p>

          {/* Tab switcher */}
          <div className="flex border-b border-warm-200 dark:border-gray-700 mb-8">
            <button
              onClick={() => setTab('shopper')}
              className={`px-6 py-3 text-sm font-semibold transition-colors border-b-2 -mb-px ${
                tab === 'shopper'
                  ? 'border-amber-500 text-amber-600'
                  : 'border-transparent text-warm-500 dark:text-warm-400 hover:text-warm-800'
              }`}
            >
              For Shoppers
            </button>
            <button
              onClick={() => setTab('organizer')}
              className={`px-6 py-3 text-sm font-semibold transition-colors border-b-2 -mb-px ${
                tab === 'organizer'
                  ? 'border-amber-500 text-amber-600'
                  : 'border-transparent text-warm-500 dark:text-warm-400 hover:text-warm-800'
              }`}
            >
              For Organizers
            </button>
          </div>

          {tab === 'shopper' ? (
            <FAQAccordion faqs={shopperFAQs} />
          ) : (
            <FAQAccordion faqs={organizerFAQs} />
          )}

          {/* Bottom help prompt */}
          <div className="mt-10 p-5 bg-amber-50 dark:bg-amber-900/20 rounded-xl text-sm text-warm-700 dark:text-warm-300">
            {tab === 'organizer' ? (
              <>
                Looking for the full walkthrough?{' '}
                <Link href="/guide" className="text-amber-600 hover:underline font-medium">Read the Organizer Guide →</Link>
              </>
            ) : (
              <>
                Still have questions?{' '}
                <Link href="/contact" className="text-amber-600 hover:underline font-medium">Contact our support team →</Link>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
};

export const getStaticProps = async () => {
  return { props: {} };
};

export default FAQPage;
