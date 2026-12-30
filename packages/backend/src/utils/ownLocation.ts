import { prisma } from '../lib/prisma';

/** Sale.locationId and Item.locationId (#311) point at a location of the workspace of the organizer the sale or item belongs to. */
export const LOCATION_NOT_THEIRS = { message: "That location was deleted or isn't yours. Please choose another one.", code: 'INVALID_LOCATION' };

export const isOwnLocation = async (locationId: unknown, organizerId: string | null | undefined): Promise<boolean> =>
  typeof locationId === 'string' && !!organizerId &&
  !!(await prisma.location.findFirst({ where: { id: locationId, workspace: { ownerId: organizerId } }, select: { id: true } }));
