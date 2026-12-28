/**
 * autoFanoutDispatcher.ts — Approve-to-Autolist Fan-Out, API tier (Discogs + Reverb only).
 *
 * See claude_docs/feature-notes/ADR-DRAFT-approve-to-autolist-fanout-2026-09-16.md,
 * "Architect Handoff — 2026-09-17", section C. This is the locked contract this file
 * implements verbatim -- do not re-derive the design here.
 *
 * Called non-blocking (`.catch(...)`, never awaited) from publishItem
 * (itemController.ts) the moment an item is approved/published. The content-script
 * tier (Craigslist, Facebook, Gumtree AU, Grailed, Poshmark, Mercari) is a SEPARATE
 * mechanism -- GET /extension/autolist-queue (extensionController.ts) -- not this file.
 * eBay is unaffected -- already automated via ebayQueueMode/ebayListingQueueCron.ts.
 *
 * Safety posture (deliberate, per the handoff):
 *   - Never trusts a value passed in from the caller -- re-reads the organizer's opt-in
 *     booleans fresh from the DB on every call.
 *   - Re-checks eligibility fresh on every call (TOCTOU-safe) -- never reuses an
 *     eligibility result computed earlier in the request.
 *   - Each platform runs in its own try/catch. One platform's failure/thrown error
 *     never blocks the other -- deliberately NOT Promise.all.
 *   - Never rethrows to the caller. publishItem's response to the organizer must never
 *     be affected by an auto-fanout failure on either platform.
 *   - publish: true -- these are the only two tiers that go straight to a live listing
 *     with no organizer review step, per the handoff's explicit contract.
 *   - ADR-132 Phase 0 (2026-09-23): Discogs publishes For Sale ONLY on a stored
 *     auto_high/confirmed release match. A "most-collected pressing" auto-pick (Patrick D3)
 *     is pushed as a Draft. needs_selection / not_in_discogs are never pushed. The old
 *     title-only 'fuzzy' tier no longer exists.
 */

import type { Item } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { resolveDiscogsMatch, upsertDiscogsListingForItem } from './discogsListingConnector';
import { upsertReverbListingForItem } from './reverbConnector';
import { checkEligibility } from '../marketplaceEligibilityRules';
import { marketplaceLotRefusal } from '../bulkLot/bulkLotExportFilter';

export async function dispatchApiTierAutoFanout(organizerId: string, item: Item): Promise<void> {
  let flags: { discogsAutoListEnabled: boolean; reverbAutoListEnabled: boolean } | null = null;
  try {
    flags = await prisma.organizer.findUnique({
      where: { id: organizerId },
      select: { discogsAutoListEnabled: true, reverbAutoListEnabled: true },
    });
  } catch (err) {
    console.error('[AutoFanout] failed to read organizer opt-in flags for organizer', organizerId, err);
    return;
  }
  if (!flags) return;

  // Bulk lots (ADR-136 Addendum C) are priced per 1,000 cards and counted in cards: neither Discogs nor Reverb can sell
  // one. Fail closed: a failed lot check also skips the fan-out (it is non-blocking and can be retried by hand).
  if (flags.discogsAutoListEnabled === true || flags.reverbAutoListEnabled === true) {
    const lotRefusal = await marketplaceLotRefusal('Discogs and Reverb', [item.id], prisma as any);
    if (lotRefusal) {
      console.info(`[AutoFanout] skipped item ${item.id}: ${lotRefusal.code}`);
      return;
    }
  }

  // Discogs -- independent try/catch; a Discogs failure must never block Reverb below.
  if (flags.discogsAutoListEnabled === true) {
    try {
      // 2026-09-22 (duplicate-listing fix): if the item is already on Discogs, the upsert
      // updates that listing (price, Draft -> For Sale) instead of creating a second one, and
      // it persists discogsListingId/discogsListedAt after a create.
      // ADR-132 Phase 0: gate on the stored release match (matcher v2 runs only when there is
      // no stored result or its inputs changed). The upsert re-enforces the same rule.
      const match = await resolveDiscogsMatch(organizerId, item.id);
      if (match.canPush && (match.status === 'auto_high' || match.status === 'confirmed')) {
        await upsertDiscogsListingForItem(organizerId, item.id, { publish: !match.draftOnly });
      } else if (match.status === 'needs_selection') {
        console.info(`[AutoFanout] Discogs skipped for item ${item.id}: organizer must choose the release (${match.reason ?? 'needs_selection'})`);
      }
    } catch (err) {
      console.error('[AutoFanout] Discogs auto-list failed for item', item.id, err);
    }
  }

  // Reverb -- independent try/catch; a Reverb failure must never block Discogs above.
  if (flags.reverbAutoListEnabled === true) {
    try {
      // S-SIZE-WEIGHT-CEILING-2026-09-27 CI FIX: this used to pass the whole Prisma `item` record
      // straight through, relying on structural typing against EligibilityCheckItem's original
      // 3-field shape (category/ebayCategoryId/title, all present on Item with matching types).
      // Adding packageLengthIn/WidthIn/HeightIn (number | null) to EligibilityCheckItem broke that
      // -- Item's real Prisma type for those fields is Decimal | null, not number | null, so the
      // structural match failed (CI Typecheck caught this, not a local run -- device_bash can't
      // touch this repo's real node_modules, see dev-environment skill). REVERB only has a
      // CATEGORY_ALLOWLIST rule (no SIZE_WEIGHT_CEILING), so it never needed those fields anyway --
      // fixed by passing the same narrow, explicit shape extensionController.ts's call sites
      // already use, instead of the whole record.
      const eligibility = checkEligibility('REVERB', {
        category: item.category,
        ebayCategoryId: item.ebayCategoryId,
        title: item.title,
      });
      if (eligibility.eligible) {
        // The upsert stores the listing id it gets back (so a later sale can end the listing) and updates an item that is
        // already on Reverb instead of listing it twice.
        await upsertReverbListingForItem(organizerId, item.id, { publish: true });
      }
    } catch (err) {
      console.error('[AutoFanout] Reverb auto-list failed for item', item.id, err instanceof Error ? err.message : 'unknown error');
    }
  }
}
