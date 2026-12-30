/**
 * Where /settings sends a signed-in visitor. Emails link to /settings/<section>; next.config.js turns that into
 * /settings?section=<section>. Organizers have tabs, shoppers one page with the section marked by an id.
 */
export function settingsTarget(roles: readonly string[] | null | undefined, section: unknown): string {
  const notifications = (Array.isArray(section) ? section[0] : section) === 'notifications';
  if (roles?.includes('ORGANIZER')) return notifications ? '/organizer/settings?tab=notifications' : '/organizer/settings';
  return notifications ? '/shopper/settings#notifications' : '/shopper/settings';
}
