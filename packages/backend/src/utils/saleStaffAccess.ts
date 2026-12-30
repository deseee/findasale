/**
 * Who may see an organizer's private sale data (crawler stats, morning briefing room, owner-only
 * views of embargoed items) (2026-10-13, security pass).
 *
 * Allowed: an ADMIN; the organizer who owns the sale; or accepted, not grace-removed members of that
 * organizer's workspace (keyed by their own userId OR by their own Organizer id, both shapes exist on
 * WorkspaceMember). Everyone else, including signed-out visitors and other organizers, is denied.
 *
 * Works with a request user from authenticate (organizerProfile attached), optionalAuthenticate (it is
 * not) or a socket-derived { id, roles } object: the caller's own Organizer is looked up by userId when
 * it was not supplied. Errors deny.
 */
import { prisma } from '../lib/prisma';

export type SaleStaffViewer = {
  id?: string | null;
  role?: string | null;
  roles?: string[] | null;
  organizerProfile?: { id?: string | null } | null;
} | null | undefined;

export function isAdminViewer(user: SaleStaffViewer): boolean {
  return Boolean(user && (user.roles?.includes('ADMIN') || user.role === 'ADMIN'));
}

export async function canAccessOrganizerSales(
  user: SaleStaffViewer,
  organizerId: string | null | undefined
): Promise<boolean> {
  if (!user?.id || !organizerId) return false;
  if (isAdminViewer(user)) return true;
  if (user.organizerProfile?.id && user.organizerProfile.id === organizerId) return true;

  try {
    return await runsOrganizerSales(user.id, organizerId, user.organizerProfile?.id);
  } catch (error) {
    console.error('[saleStaffAccess] Error resolving sale staff access (denying):', error);
    return false;
  }
}

/**
 * Is this account the organizer, or an accepted and not grace-removed member of that organizer's workspace? Throws on a
 * database error, for callers where "no" is not the safe answer (services/saleVisitXpService.ts).
 */
export async function runsOrganizerSales(
  userId: string,
  organizerId: string,
  knownOrganizerId?: string | null
): Promise<boolean> {
  let ownOrganizerId: string | null = knownOrganizerId ?? null;
  if (!ownOrganizerId) {
    const own = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
    ownOrganizerId = own?.id ?? null;
  }
  if (ownOrganizerId === organizerId) return true;

  const member = await prisma.workspaceMember.findFirst({
    where: {
      acceptedAt: { not: null },
      graceRemovedAt: null,
      workspace: { ownerId: organizerId },
      OR: [{ userId }, ...(ownOrganizerId ? [{ organizerId: ownOrganizerId }] : [])],
    },
    select: { id: true },
  });
  return Boolean(member);
}

/** Organizer ids for which runsOrganizerSales says yes to this account. Throws on a database error. */
export async function organizerIdsRunBy(userId: string): Promise<Set<string>> {
  const own = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  const memberships = await prisma.workspaceMember.findMany({
    where: { acceptedAt: { not: null }, graceRemovedAt: null, OR: [{ userId }, ...(own ? [{ organizerId: own.id }] : [])] },
    select: { workspace: { select: { ownerId: true } } },
  });
  return new Set([...(own ? [own.id] : []), ...memberships.map((m) => m.workspace.ownerId)]);
}

/**
 * User ids of everyone runsOrganizerSales says yes to for this organizer: the organizer account and the accepted, not
 * grace-removed members of its workspace, by their own account or by their organizer account. Throws on a database error.
 */
export async function organizerTeamUserIds(organizerId: string): Promise<Set<string>> {
  const [owner, members] = await Promise.all([
    prisma.organizer.findUnique({ where: { id: organizerId }, select: { userId: true } }),
    prisma.workspaceMember.findMany({
      where: { acceptedAt: { not: null }, graceRemovedAt: null, workspace: { ownerId: organizerId } },
      select: { userId: true, organizer: { select: { userId: true } } },
    }),
  ]);
  const ids = [owner?.userId, ...members.flatMap((m) => [m.userId, m.organizer?.userId])];
  return new Set(ids.filter((id): id is string => !!id));
}

/**
 * Is this user the organizer or active staff of that organizer (2026-10-13)? Staff = accepted, not
 * grace-removed member of the organizer's workspace, any role and any permission. This is the staff
 * rule for the sale street address and early-access items (GET /sales/:id, its calendar file and
 * GET /items/:id plus its public sub-resources). Admin is NOT decided here: callers check it themselves.
 */
export async function isOrganizerStaff(
  userId: string | null | undefined,
  organizerId: string | null | undefined
): Promise<boolean> {
  if (!userId || !organizerId) return false;
  return canAccessOrganizerSales({ id: userId }, organizerId);
}
