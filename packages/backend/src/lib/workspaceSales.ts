/**
 * workspaceSales.ts: a workspace works on its owner's sales only. Every write that names a sale from inside a
 * workspace (prep tasks, day-of status, team tasks) checks it here first.
 */
import { prisma } from './prisma';

/** The Organizer id that owns this workspace, or null when the workspace does not exist. */
export async function workspaceOwnerOrganizerId(workspaceId: string): Promise<string | null> {
  const workspace = await prisma.organizerWorkspace.findUnique({
    where: { id: workspaceId },
    select: { ownerId: true },
  });
  return workspace?.ownerId ?? null;
}

/** True when the sale exists and belongs to the organizer who owns the workspace. */
export async function saleBelongsToOrganizer(saleId: unknown, ownerOrganizerId: string): Promise<boolean> {
  if (typeof saleId !== 'string' || !saleId || !ownerOrganizerId) return false;
  const sale = await prisma.sale.findFirst({
    where: { id: saleId, organizerId: ownerOrganizerId },
    select: { id: true },
  });
  return !!sale;
}
