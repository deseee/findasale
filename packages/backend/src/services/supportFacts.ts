/**
 * What the support chat is told about how FindA.Sale works. The model knows nothing of the site by itself: asked how to open a
 * closed sale again, it made up that one has to email support (2026-12-30). Every line here is what the pages and the server do,
 * and __tests__/supportFacts.test.ts holds the names of pages and buttons to the pages themselves. When a page changes, change it here.
 */
import { getTierLimit, type SubscriptionTier } from '../constants/tierLimits';
import { ALWAYS_OPEN_RETURN_WINDOW_DAYS, DEFAULT_RETURN_WINDOW_HOURS, MAX_RETURN_REQUESTS, REFUND_WINDOW_DAYS } from './returnService';

const salesAtOnce = (tier: SubscriptionTier): string => {
  const limit = getTierLimit(tier, 'maxConcurrentSales');
  return limit === Number.MAX_SAFE_INTEGER ? 'no limit' : String(limit);
};

/** Pages and buttons are in double quotes, exactly as they are on the site. */
export const SUPPORT_FACTS = `How many published sales can run at the same time: ${salesAtOnce('SIMPLE')} on SIMPLE, ${salesAtOnce('PRO')} on PRO, ${salesAtOnce('TEAMS')} on TEAMS. Drafts, closed sales and sales whose end date has passed don't count.

Closing, reopening, editing and deleting a sale is done by the organizer account that owns the sale, on every plan, without contacting support:
- Closing: "Close Sale" on the dashboard or "Close Early" at the top of "Edit Sale". It ends the sale before its end date. It can be reopened.
- Reopening a closed sale: "Reopen" next to the sale under "Past Sales" on the dashboard, or "Reopen" at the top of "Edit Sale". Storefronts that are always open reopen the same way. It needs a verified email address and room within the plan's number of sales at the same time. If the sale has no items, a "Publish without items?" window asks first, and it can still be reopened. If its end date has passed, set new dates in "Edit Sale" first: with the old dates it is open again, but shoppers don't find it in search.
- Dates and hours: "Edit Sale", change the dates or times, then "Save Changes". This works for drafts, live sales and closed sales. The end has to be after the start. A storefront that is always open has no dates.
- Deleting: "Delete" on the "Manage Sales" page or "Delete Sale" in "Edit Sale". The organizer can't undo it. Shoppers with a hold on an item are told that it was released. Records of purchases and reviews are kept. To only take a sale down for now, close it instead.
- Making a new storefront that is always open needs the TEAMS plan. Reopening or editing one that exists doesn't.

Returns and refunds:
- A shopper asks with "Request Return" on the receipt, until ${DEFAULT_RETURN_WINDOW_HOURS} hours after the sale ends, or after the payment if that came later. At a storefront that is always open it is ${ALWAYS_OPEN_RETURN_WINDOW_DAYS} days from the payment. Some sales have a return window of their own, and the receipt shows whether a return can still be asked for. A shopper can ask up to ${MAX_RETURN_REQUESTS} times for one purchase.
- The organizer answers with "Approve" or "Decline" under "Return requests" on the "Orders" page, once per request. Approving sends no money back.
- The organizer makes the refund with the "Refund" button on the "Payouts" or "Orders" page, within ${REFUND_WINDOW_DAYS} days of the purchase, or within ${REFUND_WINDOW_DAYS} days of approving a return that was asked for in time. After that, a card payment can be refunded in the organizer's Square Dashboard, up to a year after the payment. Money taken in cash is handed back by the organizer.

Square, for card payments:
- Connect it under "Settings", "Payments", "Connect Square". Square then pays the organizer out to their bank.
- A sale can be published without Square, but shoppers can't pay by card until it is connected.
- If "Settings" says "Square is not connected" after it was connected before, press "Connect Square again" and sign in to Square.`;

export const SUPPORT_HONESTY = `The facts above, and any guides given below, are all you know about how the site works. Never make up a page, button, rule, price, deadline or process. If they don't answer the question, say that you are not sure and suggest support@finda.sale. Don't send someone to support for something the facts above say they can do themselves.`;
