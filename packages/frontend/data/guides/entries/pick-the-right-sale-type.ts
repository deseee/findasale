import { GuideEntry } from '../index';

const entry: GuideEntry = {
  slug: 'pick-the-right-sale-type',
  title: "Pick the right sale type for what you're running",
  audience: 'organizer',
  format: 'written',
  priority: 1,
  relatedGuides: ['create-your-first-sale', 'schedule-and-visibility', 'retail-mode'],
  videoUrl: undefined,
  body: `Choosing the right sale type matters before you publish.
It controls which features are available and how your sale appears in search.
If you picked the wrong one, you can change it in **Edit Sale**, before and after you publish.

---

## Estate Sale

An estate sale is a household liquidation event, usually spread across multiple rooms.
Items are priced individually and buyers browse in person.
Most estate sales run two to three days.

**Best for:** Full-house liquidations, estate settlements, downsizing a property.

**Features unlocked:** Standard item catalog, multi-day scheduling, Hubs for overflow locations.

---

## Yard Sale

A yard sale is an outdoor or driveway event with mixed household items.
Prices tend to be low, turnover is fast, and setup is minimal.

**Best for:** One-day neighborhood sales, moving sales, quick household cleanouts.

**Features unlocked:** Standard item catalog, single-day or weekend scheduling.

---

## Flea Market

A flea market is a multi-vendor event where each vendor manages their own inventory.
As the organizer, you host the space: vendors each handle their own table or booth.

**Best for:** Organizers running a market where multiple sellers participate, indoor or outdoor.

**Features unlocked:** Vendor management, per-vendor item catalogs, Hubs for booth areas.

---

## Auction

An auction sells items to the highest bidder.
FindA.Sale supports two formats: timed (online bidding with a countdown) and live (in-person with an auctioneer).

**Best for:** High-value items, antique collections, estate jewelry, farm equipment.

**Features unlocked:** Bidding system, bid-bot (auto-bid up to a max), auction close and winner notification, secure checkout for winners.

---

## Storefront (retail)

A storefront is a shop or boutique that is always open.
It works like a regular sale but has no start or end date. It's designed for organizers who run a permanent or semi-permanent booth.

**Needs the TEAMS plan.** You can't save or publish this type on SIMPLE or PRO.

**Best for:** Shops with ongoing stock, flea market regulars with a fixed booth, estate liquidators with ongoing inventory.

**Features unlocked:** An always-open listing with nothing to renew. See [Run a permanent storefront with Retail Mode](retail-mode.md).

### Consignment shop

A consignment shop is a kind of storefront, not a sale type of its own. Choose **Storefront**, then **Consignment Shop** as the closest fit.
It holds items that belong to third parties.
You sell on their behalf and take a percentage.
The consignor portal lets you track which items belong to whom and calculate payouts.

**Best for:** Ongoing consignment shops, organizers who handle goods for multiple clients all year.

**Features on the TEAMS plan, with every sale type:** Consignor portal, per-consignor item tracking, payout reports. For a sale with dates, like a multi-consignor estate sale, pick the type of that sale and link the items to their consignors.

---

## What happens if you pick the wrong type?

Open **Edit Sale**, choose another **Sale Type** and save. That works before and after you publish, and the sale stays live.
No shopper data or item data is lost when you change it.

Three types ask for something more:

- **To Storefront:** you need the TEAMS plan. The dates of the sale go away, because a storefront is always open.
- **From Storefront to another type:** set a start and end date. A storefront has none of its own.
- **To Vendor Booth:** you need a booth of your own at a mall or market on FindA.Sale.

---

## How sale type affects features

| Sale type | Bidding | Consignor portal | Vendor management | Always open |
|---|---|---|---|---|
| Estate Sale | No | On TEAMS | No | No |
| Yard Sale | No | On TEAMS | No | No |
| Auction | Yes | On TEAMS | No | No |
| Flea Market | No | On TEAMS | Yes | No |
| Storefront, also as a consignment shop (needs TEAMS) | No | Yes | No | Yes |

---

## Common questions

**Can I run an auction that also has fixed-price items?**
Yes. An Auction sale type supports both bidding items and buy-now items. Set individual items as "Auction" or "Fixed Price" in the item edit form.

**I run estate sales but sometimes take consignment items too. Which type do I pick?**
Pick Estate Sale. Tracking consignors and their payouts doesn't depend on the sale type: on the TEAMS plan you can link items to a consignor in any sale. Pick Storefront with Consignment Shop if you run a shop that is always open.

**Can a flea market vendor use FindA.Sale for their own booth?**
Yes: a vendor can create their own sale listing independent of the market organizer. The market organizer's Flea Market sale type is for managing the event itself, not individual vendor storefronts.

**What's the difference between Auction and Estate Sale with high-value items?**
Estate Sale items have a fixed asking price. Auction items go to the highest bidder. If you want to let buyers compete on price, choose Auction. If you want to set prices yourself, choose Estate Sale.

---

## Related guides

- [Create your first sale, step by step](create-your-first-sale.md)
- [Choose your sale dates and when shoppers can see it](schedule-and-visibility.md)
- [Run a permanent storefront with Retail Mode](retail-mode.md)`,
};

export default entry;
