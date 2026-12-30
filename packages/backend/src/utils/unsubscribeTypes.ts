import { isOrganizerDigestEnabled } from './digestPrefs';

/**
 * Unsubscribe type to notification preference field mapping.
 * Maps unsubscribe token types to the notificationPrefs JSON field keys.
 */
export const TYPE_TO_PREF_MAP: Record<string, string> = {
  all: 'all',
  weekly: 'emailWeeklyDigest',
  // Added 2026-09-29: the organizer weekly performance digest has its OWN opt-out so a user who is
  // both a shopper and an organizer can turn off one weekly email without losing the other.
  // Readers fall back to emailWeeklyDigest when this key was never set (utils/digestPrefs.ts).
  organizerWeekly: 'emailWeeklyOrganizerDigest',
  flash: 'emailFlashDeals',
  newSales: 'emailNewSalesFromFollowed',
  messages: 'pushMessages',
  // Added 2026-09-05 (saleEndingSoonJob per-recipient unsubscribe fix): no existing
  // key covers "this specific followed sale is about to end" -- newSales is for a new
  // sale from a followed ORGANIZER, priceDrops/flash/weekly are unrelated categories.
  saleEndingSoon: 'emailSaleEndingSoon',
  // Added 2026-09-06 (Gmail-bulk-mail content audit fix): priceDropService.ts's own gate
  // (priceAlertsEnabledFor) reads notificationPrefs.priceAlerts -- NOT emailPriceDropAlerts
  // (the field the old 'priceDrops' type used to flip). A price-drop unsubscribe link
  // built with type 'priceDrops' would report success but never actually stop the emails,
  // since nothing reads that field. This new type targets the field the sender actually
  // checks. Confirmed same session (repo-wide grep) that no email template or frontend
  // page ever builds a 'priceDrops' link or reads emailPriceDropAlerts for this purpose --
  // the dead 'priceDrops'/emailPriceDropAlerts entries were removed from both maps
  // (ADR: claude_docs/feature-notes/adr-dormant-email-functions-2026-09-06.md). The
  // emailPriceDropAlerts field itself is untouched -- it is still written by the shared
  // 'all' unsubscribe/resubscribe branches of unsubscribeController alongside the other legacy pref flags.
  priceAlerts: 'priceAlerts',
  // Added 2026-09-29: the "Stop sale-day reminders" link in sale reminder emails. It used to carry type
  // 'newSales' (followed-organizer alerts), so clicking it switched off an unrelated email and reminders kept
  // coming (nothing on the reminder path read that pref). Reminders now check emailSaleReminders and the
  // subscriber's emailOptOutAt (see markSaleReminderRowsOptedOut). Old 'newSales' tokens still work.
  saleReminders: 'emailSaleReminders',
};

/** Has this person left mail of this type switched on? Only an explicit "off" counts as off. */
export function emailTypeEnabled(type: string, prefs: unknown): boolean {
  if (type === 'organizerWeekly') return isOrganizerDigestEnabled(prefs);
  const key = TYPE_TO_PREF_MAP[type];
  const own = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? (prefs as Record<string, unknown>) : {};
  return !key || own[key] !== false;
}

/** The unsubscribe token in a message's links, or null when it has none. The signed links for people without an account (three parts with dots) are not one. */
export function unsubscribeTokenIn(message: { listUnsubscribe?: string; html?: string }): string | null {
  const found = /unsubscribe\?token=([A-Za-z0-9]{20,128})(?![\w.-])/.exec(`${message.listUnsubscribe ?? ''} ${message.html ?? ''}`);
  return found ? found[1] : null;
}
