import cron from 'node-cron';
import { prisma } from '../index';
import { cronGuard } from '../utils/cronGuard';
import { notifyPriceDropAlerts } from '../services/priceDropService';
import { applyCharmPricing } from '../utils/charmPricing';
import { recordItemPriceHistory } from '../utils/itemPriceHistory';
import {
  classifyPropagationFailure,
  resolveSyncStateAfterFailure,
  formatPropagationFailureReason,
  propagateMarkdownPriceToMarketplaces,
} from '../services/markdownPricePropagationService';
import {
  DEFAULT_MARKDOWN_PRECEDENCE,
  loadMarkdownPrecedences,
  cycleItemSelection,
  cycleWriteLock,
  isCycleClaim,
} from '../services/markdownPrecedence';

// Manual reschedule (2026-09-28): Patrick rejected the freshly-added 30%-at-90-days step for
// these specific items -- they're re-anchored to count their markdown age from TODAY instead of
// their real Item.createdAt, so the existing 10%/20%/30% step schedule naturally lands on 20%
// ~30 days from today and 30% ~60 days from today, through this SAME cron -- no separate
// mechanism, no scheduled task, no manual re-visit needed. Full rationale + item list:
// claude_docs/STATE.md, 2026-09-28 "Markdown cycle re-anchored to today" entry. Safe to delete
// this block (and the matching Item.excludeFromMarkdown=false flip already applied in prod) once
// these items have genuinely progressed through step 3 on their own.
const MANUAL_RESCHEDULE_2026_09_28_RESET_DATE = new Date('2026-09-28T00:00:00.000Z');
const MANUAL_RESCHEDULE_2026_09_28 = new Set<string>([
  'cmo3etpx2005hjqsuvzlkt8qz', 'cmqty043y000d10d709l1bvmh', 'cmo3eu1fs0071jqsuty6i4ylj',
  'cmrqqed8b000o65c9j2tc3zvm', 'cmrny4bx1001qzziuj4px4uge', 'cmrl2jchz0040toh5ueiwwe0x',
  'cmp5t9ti70011aez9qhibef89', 'cmraxz51l000j4oj3i4f2phda', 'cmrw8nhz5000fttrxfrdmph9n',
  'cmrxod7ke07tx964qb11j1g8k', 'cmo3et5xq002tjqsuysekqdgn', 'cmrxrtogd0040c635xs353n4t',
  'cmrw9y9y00057ttrx70bmy0yb', 'cmrqoo320003nl0suipskoaaq', 'cmo3et2pb002djqsuyta1cslc',
  'cmqquxqzt03lzvg73obk6zjl4', 'cmrw9x5cf004tttrxl5fcseek', 'cmo3esx0d001ljqsu04f1sqce',
  'cmrw99uuj001httrx6pq1x54y', 'cmnzf780a0009pf19ru5qppqn', 'cmrqomljh0036l0sun11zqpme',
  'cmrz4zcic00165u6ij51u9jw5', 'cmo3etg510045jqsuonjetsxy', 'cmrqpqatn005ul0sum3ij77kx',
  'cmrwfr4fx00cnttrxaoapddis', 'cmrw99p6k001bttrx748zp8gj', 'cmrpc4cmi000dp898frzfig5d',
  'cmpbizn7z000j3lq1rjrvn5js', 'cmrw9bgzt0029ttrx1var3b5l', 'cmrxoc33307tg964qy9z1svk7',
  'cmo3eu8nx0081jqsu6sllmvrz', 'cmrxva48p0018yfdtyiokw6by', 'cmo3espav000ljqsu3bnov2y1',
  'cmrquyyx1000dgf1d44docskn', 'cmqbb252i000i60qq7eilco9z', 'cmo3et6qm002xjqsuthjk52y1',
  'cmrayoh6l000p4oj3bqi8i7ml', 'cmp5s7yws000jaez9syc3uibr', 'cmrayp7vw000x4oj3qyycn0j3',
  'cmrw9af83001zttrxjzaj1gfx', 'cmo3eu4ku007hjqsun9d5whez', 'cmo3etk7l004pjqsuzxte6o6c',
  'cmo3etdqw003tjqsuafrmio8v', 'cmo3et3h3002hjqsunq585y4q', 'cmrquadyw001i1ai5knbo035l',
  'cmo3eths3004djqsuy581midm', 'cmrqv767s000ygf1dm4wsve8n', 'cmrxr9kjp001fc6356wrji9fi',
  'cmr10n7gn001q9s0og8f6qgv8', 'cmo3eu67c007pjqsu72da045s', 'cmrazyk1r001b4oj34vx5nvyk',
  'cmp5prjex000gaez9d5e9fjic', 'cmqquygw903m3vg730xi5sbov', 'cmr3xian9000da80uqhepuyad',
]);

// Fresh start for the whole shop (2026-12-26): Patrick put every item that automatic cuts had lowered back to its original
// price, and said "Regularly scheduled cuts can start 30 days from now". So every item this shop already had that day counts
// its age from Dec 26: the 30/60/90-day steps land on Jan 25, Feb 24 and Mar 26 (the 10:08 PM Eastern runs). Items added
// later count from their own creation date as usual, and no other organizer is affected. This replaces the list of ten ids
// from earlier the same day (those ten are the shop's too) and is checked BEFORE the September set, whose ids it includes.
// Restored items carry Item.excludeFromMarkdown = true until this is deployed; switch that off only after the deploy, or the
// schedule would count from Item.createdAt and jump straight to the last step.
const SHOP_FRESH_START_ORGANIZER_ID = 'cmnxueoas0005tfv8brnc0kky';
const SHOP_FRESH_START_DATE = new Date('2026-12-26T18:40:00.000Z');
// Midnight Eastern at the end of Dec 26, the day the prices went back up.
const SHOP_FRESH_START_CREATED_BEFORE = new Date('2026-12-27T05:00:00.000Z');

/** The date an item's markdown age counts from: its creation date, unless it was given a fresh start (newest one wins). */
export function markdownStartDate(item: { id: string; createdAt: Date | string }, organizerId?: string | null): Date {
  const createdAt = new Date(item.createdAt);
  if (organizerId === SHOP_FRESH_START_ORGANIZER_ID && createdAt < SHOP_FRESH_START_CREATED_BEFORE) {
    // Never earlier than the item itself: something listed on the evening of Dec 26 keeps its own date.
    return createdAt > SHOP_FRESH_START_DATE ? createdAt : SHOP_FRESH_START_DATE;
  }
  if (MANUAL_RESCHEDULE_2026_09_28.has(item.id)) return MANUAL_RESCHEDULE_2026_09_28_RESET_DATE;
  return createdAt;
}

/**
 * The step an item has really had since its start date. A manual price edit keeps markdownStepIndexApplied (see
 * utils/itemPriceHistory.ts), so an item that was cut, put back to full price by hand and then given a fresh start still
 * carries the step from before it: at the last step it would never be cut again, at step 2 it would skip steps 1 and 2.
 * That old step counts as none when the item has a fresh start, is not marked down now, and is still too young, counting
 * from the fresh start, to have reached it. A step taken after the fresh start is always old enough, so it still counts.
 */
export function appliedStepSinceStart(
  item: { createdAt: Date | string; markdownStepIndexApplied: number | null; markdownApplied: boolean | null },
  startDate: Date,
  daysSinceStart: number,
  steps: Array<{ stepOrder: number; dayThreshold: number }>,
): number {
  const applied = item.markdownStepIndexApplied ?? 0;
  if (applied === 0 || item.markdownApplied || startDate <= new Date(item.createdAt)) return applied;
  const step = steps.find((s) => s.stepOrder === applied);
  return step && daysSinceStart < step.dayThreshold ? 0 : applied;
}

/**
 * Feature: Automatic Markdown Cycles (PRO Tier)
 * Apply time-based automatic price reductions based on organizer-defined markdown cycles.
 *
 * ADR-markdown-cycle-n-steps (2026-09-28): a cycle now has 1-6 ordered MarkdownCycleStep rows
 * (dayThreshold, pctOff) instead of the old hardcoded first/second pair. For each active
 * MarkdownCycle:
 * 1. Find items where organizerId matches (or saleId matches if cycle is sale-scoped).
 * 2. For each item, find the LAST step (highest stepOrder) whose dayThreshold has been reached
 *    by item.createdAt. This is what makes the job catch-up safe: an item that aged past two
 *    thresholds between runs (a skipped night, or a cycle just turned on for already-old items)
 *    lands on the correct final step in one pass, never double-applying, never skipping one.
 * 3. Skip if no step's threshold is met yet, or if that step is <= the step already applied
 *    (Item.markdownStepIndexApplied -- null treated as 0). Every markdown percentage is off the
 *    ORIGINAL price (Item.priceBeforeMarkdown, captured once at the first-ever step applied),
 *    never cumulative -- unchanged from before.
 * 4. Per-item write (each item needs its own current price and its own computed new price). Since
 *    2026-10-30 it is an updateMany scoped to that one id plus guard conditions, so it is a no-op when
 *    markdownCron.ts (or an organizer edit) got to the item first.
 * 5. Log counts.
 *
 * 2026-11-04: the organizer may choose which mechanism wins (services/markdownPrecedence.ts). FIRST_WINS (default)
 * and SALE_TIERS_WIN keep the markdownTierApplied = 0 guard exactly as before. CYCLES_WIN lets a cycle claim an item
 * the Day-2/Day-3 cron already tiered: the step pointer logic is unchanged (no step applied twice), the price is
 * still computed off priceBeforeMarkdown, a claim never raises the price, and it resets markdownTierApplied to 0.
 *
 * Runs nightly at 3:00 AM UTC (after shopAutoRenewJob at 1:00 AM UTC, before reverseAuctionJob at 6:00 AM UTC)
 */
export function scheduleMarkdownCycleCron(): void {
  // 0 3 * * * = 3:00 AM UTC every day
  cron.schedule('8 3 * * *', cronGuard({ jobName: 'markdownCycleCron' }, async () => { // staggered off huntPassExpiryCron's 0 3 * * * 2026-08-04 cost-optimization batch
    const now = new Date();

    // Find all active markdown cycles, with their steps ordered ascending.
    // 2026-09-29 (Patrick D1/D2): markdown CYCLES are a paid feature, so only cycles whose organizer
    // is currently PRO/TEAMS run (precedent: ebayListingQueueCron.ts). An organizer whose tier has
    // dropped to SIMPLE keeps their cycle rows and already-discounted prices untouched; the cycle
    // simply stops advancing and nothing is auto-restored. There is deliberately no grace-period
    // clause: organizers keep paid features until the subscription actually runs out, at which
    // point the tier column itself is SIMPLE.
    const cycles = await prisma.markdownCycle.findMany({
      where: {
        isActive: true,
        organizer: { subscriptionTier: { in: ['PRO', 'TEAMS'] } },
      },
      include: {
        sale: { select: { id: true, organizerId: true, saleType: true, moveOutDate: true } },
        steps: { orderBy: { stepOrder: 'asc' } },
      },
    });

    if (cycles.length === 0) {
      // Silent — nothing to do
      return;
      }

      console.log(`[markdown-cycle-cron] Found ${cycles.length} active markdown cycles to process`);

      // 2026-11-04: which mechanism wins, per organizer (missing = FIRST_WINS, the 2026-10-30 behavior).
      const precedenceByOrganizer = await loadMarkdownPrecedences(
        prisma,
        cycles.map((c) => c.organizerId),
        '[markdown-cycle-cron]'
      );

      let totalMarkdownsApplied = 0;

      for (const cycle of cycles) {
        try {
          if (cycle.steps.length === 0) {
            // No steps configured (e.g. a cycle created before this migration's backfill
            // somehow ended up empty) -- nothing to apply, and nothing to log as an error.
            continue;
          }

          const precedence = precedenceByOrganizer.get(cycle.organizerId) ?? DEFAULT_MARKDOWN_PRECEDENCE;

          // Determine item query filter based on whether cycle is sale-scoped or organizer-wide
          const itemFilter: any = {
            status: 'AVAILABLE',
            price: { gt: 0 }, // Only items with a price
            excludeFromMarkdown: false, // ADR item-exclude-from-markdown (2026-09-28): organizer opt-out
            reverseAuction: false, // a running daily drop has its own steps and lowest price
            deletedAt: null,
            // 2026-10-30: one mechanism per item -- never an item the free Day-2/Day-3 cron (markdownCron.ts) has
            // already tiered. That cron in turn skips items a cycle step has been applied to, and both writes
            // below repeat the condition, so the two crons can never both cut the same item.
            // 2026-11-04: from the organizer's markdown precedence; { markdownTierApplied: 0 } unless CYCLES_WIN.
            ...cycleItemSelection(precedence),
          };

          if (cycle.saleId) {
            // Sale-scoped cycle
            itemFilter.saleId = cycle.saleId;
          } else {
            // Organizer-wide cycle
            itemFilter.organizerId = cycle.organizerId;
          }

          // Feature #411: Dorm Dash — 2x markdown rate when moveOutDate is within 48 hours
          const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;
          const isDormDashUrgent =
            cycle.sale?.saleType === 'DORM_DASH' &&
            cycle.sale?.moveOutDate != null &&
            new Date(cycle.sale.moveOutDate).getTime() - now.getTime() <= FORTY_EIGHT_HOURS_MS;
          const dormDashMultiplier = isDormDashUrgent ? 2 : 1;

          if (isDormDashUrgent) {
            console.log(`[markdown-cycle-cron] DORM_DASH urgency detected for cycle ${cycle.id} — applying 2x markdown rate`);
          }

          const finalStepOrder = cycle.steps[cycle.steps.length - 1].stepOrder;

          // Cheap SQL-side filter: only items that haven't reached the cycle's final step yet.
          // The precise "which step is this item eligible for right now" decision happens in
          // JS below, per item, since it depends on comparing item age against N thresholds.
          const candidateItems = await prisma.item.findMany({
            where: {
              ...itemFilter,
              OR: [
                { markdownStepIndexApplied: null },
                { markdownStepIndexApplied: { lt: finalStepOrder } },
                // A step left over from before the shop's fresh start is sorted out per item (appliedStepSinceStart).
                ...(cycle.organizerId === SHOP_FRESH_START_ORGANIZER_ID ? [{ markdownApplied: false }] : []),
              ],
            },
            select: {
              id: true,
              price: true,
              createdAt: true,
              priceBeforeMarkdown: true,
              markdownStepIndexApplied: true,
              markdownApplied: true,
              markdownTierApplied: true,
              ebayOfferId: true,
              ebayListingId: true,
              discogsListingId: true,
              reverbListingId: true,
              ebaySyncAttempts: true,
            },
          });

          for (const item of candidateItems) {
            // Creation date, unless the item was given a fresh start -- see markdownStartDate above.
            const effectiveStartDate = markdownStartDate(item, cycle.organizerId);
            const daysSinceCreated = (now.getTime() - effectiveStartDate.getTime()) / (24 * 60 * 60 * 1000);

            // Find the LAST (highest stepOrder) step whose threshold has been reached.
            let targetStep: (typeof cycle.steps)[number] | null = null;
            for (const step of cycle.steps) {
              if (daysSinceCreated >= step.dayThreshold) {
                targetStep = step;
              } else {
                break; // steps are ordered ascending by dayThreshold -- no later step qualifies either
              }
            }

            if (!targetStep) {
              continue; // item hasn't reached even the first step's threshold yet
            }

            const alreadyAppliedStepOrder = appliedStepSinceStart(item, effectiveStartDate, daysSinceCreated, cycle.steps);
            if (targetStep.stepOrder <= alreadyAppliedStepOrder) {
              continue; // already at or past this step
            }

            // priceBeforeMarkdown is captured once, at the first-ever step applied to this
            // item (by ANY markdown mechanism) -- exactly as before. Every step's price is
            // computed off this original price, never cumulative.
            const originalPrice = item.priceBeforeMarkdown ?? item.price!;
            const effectivePct = Math.min(100, targetStep.pctOff * dormDashMultiplier);
            // ADR-128 follow-up (2026-09-19): eBay rejects any listing price below $0.99
            // (errorId 25016) -- never push the organizer's price below eBay's own minimum.
            // 2026-09-29 (Patrick decision): markdown prices land on the nearest keystone (.49/.99).
            // originalPrice may itself be an organizer's manual override -- that stays the true
            // price; only the computed markdown result is rounded.
            const newPrice = Math.max(0.99, applyCharmPricing(originalPrice * (1 - effectivePct / 100)));

            const currentPrice = item.price!;
            const isNoopPriceMatch = Math.abs(currentPrice - newPrice) < 0.005;
            // 2026-11-04: CYCLES_WIN claiming an item the Day-2/Day-3 cron tiered. The claim resets the tier
            // pointer (one owner per item) and never raises the price.
            const claim = isCycleClaim(precedence, item);
            const tierLock = cycleWriteLock(precedence, item);
            const claimData = claim ? { markdownTierApplied: 0 } : {};

            if (isNoopPriceMatch || (claim && newPrice > currentPrice)) {
              // Self-healing path for the migration to this N-step model: an item already
              // marked down under the OLD 2-step logic (or a previous run of this same loop)
              // is already sitting at this step's target price. Just stamp the pointer --
              // no price write, no history row, no alert, no marketplace push.
              await prisma.item.updateMany({
                where: { id: item.id, ...tierLock, markdownStepIndexApplied: item.markdownStepIndexApplied },
                data: { markdownStepIndexApplied: targetStep.stepOrder, ...claimData },
              });
              continue;
            }

            // 2026-10-30: conditional write = the cross-cron lock (see itemFilter above). It lands only while the item
            // is still untiered by markdownCron.ts, still at the step and price read above, and still eligible.
            const written = await prisma.item.updateMany({
              where: {
                id: item.id,
                status: 'AVAILABLE',
                excludeFromMarkdown: false,
                ...tierLock,
                markdownStepIndexApplied: item.markdownStepIndexApplied,
                price: currentPrice,
              },
              data: {
                ...claimData,
                priceBeforeMarkdown: originalPrice,
                price: newPrice,
                markdownApplied: true,
                markdownStepIndexApplied: targetStep.stepOrder,
                // Physical Markdown Alert List (2026-09-25): this step just changed the
                // price -- (re)surface this item on the staff "needs physical re-tagging"
                // list, even if staff already re-tagged it for an earlier step.
                markdownPhysicallyAppliedAt: null,
                // ADR markdown-cycle-ebay-price-sync (2026-09-15): stamp so the
                // ebayListingSyncCron.ts pull-sync guard knows this price change
                // hasn't reached eBay yet and won't clobber it back on the next pull.
                priceUpdatedAt: new Date(),
                // ADR-128 (2026-09-19): the desired price just moved and eBay has not
                // confirmed it yet. Resolved to SYNCED or FAILED_* by the propagation
                // block below, inside this same iteration.
                ...(item.ebayOfferId || item.ebayListingId
                  ? { ebaySyncState: 'PENDING' as const, ebaySyncAttempts: 0 }
                  : {}),
              },
            });
            if (written.count === 0) continue; // lost the race (markdownCron.ts, organizer edit, status change)

            // Audit trail: every markdown step writes an ItemPriceHistory row (recordItemPriceHistory never throws,
            // so a history-write failure can never break the markdown loop itself).
            await recordItemPriceHistory(prisma, {
              itemId: item.id,
              price: newPrice,
              changedBy: 'markdown',
              note: `Markdown step ${targetStep.stepOrder} (${effectivePct}% off original $${originalPrice.toFixed(2)}, cycle ${cycle.id})`,
            });

            // Tell anyone who favorited this item that its price just dropped.
            notifyPriceDropAlerts(item.id, currentPrice, newPrice).catch(err =>
              console.warn(`[markdown-cycle-cron] price drop alert failed for item ${item.id}:`, err)
            );

            // ADR markdown-cycle-ebay-price-sync (2026-09-15), Dev Instructions step 6:
            // propagate the new price to eBay (Discogs/Reverb are wired too, see
            // markdownPricePropagationService.ts). Awaited so a confirmed eBay push can
            // stamp ebayPriceSyncedAt before moving to the next item, but wrapped in
            // try/catch so a propagation failure never blocks the loop.
            try {
              const propResults = await propagateMarkdownPriceToMarketplaces({
                id: item.id,
                organizerId: cycle.organizerId,
                price: newPrice,
                ebayOfferId: item.ebayOfferId,
                ebayListingId: item.ebayListingId,
                discogsListingId: item.discogsListingId,
                reverbListingId: item.reverbListingId,
              });
              const ebayResult = propResults.find(r => r.platform === 'EBAY');
              if (ebayResult?.ok) {
                await prisma.item.update({
                  where: { id: item.id },
                  data: {
                    ebayPriceSyncedAt: new Date(),
                    ebayLivePrice: newPrice,
                    ebaySyncState: 'SYNCED',
                    ebaySyncFailureReason: null,
                    ebaySyncAttempts: 0,
                  },
                });
              } else if (ebayResult) {
                const failureClass = classifyPropagationFailure(ebayResult.reason, ebayResult.detail);
                const nextSyncState = resolveSyncStateAfterFailure(failureClass, (item.ebaySyncAttempts ?? 0) + 1, ebayResult.reason);
                await prisma.item.update({
                  where: { id: item.id },
                  data: {
                    ebaySyncState: nextSyncState,
                    ebaySyncFailureReason: formatPropagationFailureReason(ebayResult.reason, ebayResult.detail),
                    ebaySyncAttempts: { increment: 1 },
                  },
                });
                console.warn(
                  `[markdown-cycle-cron] item ${item.id} eBay propagation did not confirm (${failureClass} -> ${nextSyncState}): ${ebayResult.reason ?? 'unknown'}`
                );
              }
            } catch (propErr) {
              console.error(`[markdown-cycle-cron] propagation threw for item ${item.id}:`, propErr);
            }

            totalMarkdownsApplied += 1;
          }

          if (candidateItems.length > 0) {
            console.log(
              `[markdown-cycle-cron] Processed ${candidateItems.length} candidate items for cycle ${cycle.id}${isDormDashUrgent ? ' (2x DORM_DASH rate)' : ''}`
            );
          }
        } catch (cycleError) {
          console.error(`[markdown-cycle-cron] Error processing cycle ${cycle.id}:`, cycleError);
          // Continue with next cycle
        }
      }

    if (totalMarkdownsApplied > 0) {
      console.log(`[markdown-cycle-cron] Total items marked down: ${totalMarkdownsApplied}`);
    }
  }));

  console.log('[markdown-cycle-cron] Registered automatic markdown cycle cron (3:00 AM UTC daily)');
}
