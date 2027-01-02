/**
 * Can this Square connection really take a card payment? (2026-12-30)
 *
 * "squareOnboarded" only says that Square was connected once. A charge also needs a sign-in (access token) that works or can be
 * renewed, and a booth linked to its owner's organizer account has none of its own: it charges with the organizer's, as long as
 * both point at the same Square merchant. The pages used to show the flag alone, so a booth could read "connected" while every
 * card payment was refused, and the connect button answered "already connected". These are the same rules as
 * resolveOrganizerSquareAccessToken and resolveVendorBoothSquareAccessToken, read from the database only (no call to Square).
 */
import { prisma } from '../lib/prisma';

/** CONNECTED takes cards. RECONNECT was connected before and needs a new sign-in. NOT_CONNECTED never was. */
export type SquareConnectionState = 'CONNECTED' | 'RECONNECT' | 'NOT_CONNECTED';

const EXPIRY_SKEW_MS = 5 * 60 * 1000; // as in squarePaymentService

export const SQUARE_SIGN_IN_SELECT = {
  squareAccessTokenEncrypted: true,
  squareRefreshTokenEncrypted: true,
  squareTokenExpiresAt: true,
} as const;

interface SquareSignIn {
  squareAccessTokenEncrypted?: string | null;
  squareRefreshTokenEncrypted?: string | null;
  squareTokenExpiresAt?: Date | string | null;
}

/** A stored sign-in that still works, or that can be renewed without the owner. */
export function hasUsableSquareSignIn(row: SquareSignIn | null | undefined): boolean {
  if (!row?.squareAccessTokenEncrypted) return false;
  if (!row.squareTokenExpiresAt || row.squareRefreshTokenEncrypted) return true;
  return new Date(row.squareTokenExpiresAt).getTime() > Date.now() + EXPIRY_SKEW_MS;
}

export function organizerSquareState(
  organizer: (SquareSignIn & { squareMerchantId?: string | null; squareOnboarded?: boolean | null }) | null | undefined
): SquareConnectionState {
  if (!organizer?.squareMerchantId) return 'NOT_CONNECTED';
  return organizer.squareOnboarded && hasUsableSquareSignIn(organizer) ? 'CONNECTED' : 'RECONNECT';
}

const ORGANIZER_SELECT = { squareMerchantId: true, squareOnboarded: true, ...SQUARE_SIGN_IN_SELECT } as const;

/** For callers that hold an organizer row without its sign-in (never send that to a browser). */
export async function loadOrganizerSquareState(organizerId: string): Promise<SquareConnectionState> {
  return organizerSquareState(await prisma.organizer.findUnique({ where: { id: organizerId }, select: ORGANIZER_SELECT }));
}

/** The state of each booth, in two queries however many there are. A booth that does not exist is NOT_CONNECTED. */
export async function loadBoothSquareStates(boothIds: string[]): Promise<Map<string, SquareConnectionState>> {
  const states = new Map<string, SquareConnectionState>(boothIds.map((id) => [id, 'NOT_CONNECTED']));
  if (boothIds.length === 0) return states;
  const booths = await prisma.vendorBooth.findMany({
    where: { id: { in: boothIds } },
    select: { id: true, userId: true, squareAccountId: true, squareOnboarded: true, ...SQUARE_SIGN_IN_SELECT },
  });
  const ownerIds = booths.filter((b) => b.squareAccountId && !b.squareAccessTokenEncrypted && b.userId).map((b) => b.userId as string);
  const organizers = ownerIds.length
    ? await prisma.organizer.findMany({ where: { userId: { in: ownerIds } }, select: { userId: true, ...ORGANIZER_SELECT } })
    : [];
  const organizerOf = new Map(organizers.map((o) => [o.userId, o]));

  for (const booth of booths) {
    if (!booth.squareAccountId) continue;
    const organizer = booth.userId ? organizerOf.get(booth.userId) : undefined;
    const signedIn = booth.squareAccessTokenEncrypted
      ? hasUsableSquareSignIn(booth)
      : organizer?.squareMerchantId === booth.squareAccountId && organizerSquareState(organizer) === 'CONNECTED';
    states.set(booth.id, booth.squareOnboarded && signedIn ? 'CONNECTED' : 'RECONNECT');
  }
  return states;
}

/** What a list or status answer says about each booth: the flag is only true when a card payment can go through. */
export async function withTrueSquareState<T extends { id: string }>(
  booths: T[]
): Promise<Array<T & { squareOnboarded: boolean; squareState: SquareConnectionState }>> {
  const states = await loadBoothSquareStates(booths.map((b) => b.id));
  return booths.map((b) => {
    const squareState = states.get(b.id) ?? 'NOT_CONNECTED';
    return { ...b, squareOnboarded: squareState === 'CONNECTED', squareState };
  });
}

/** Why this booth can't be paid by card, for the person at the register. Null when it can. */
export function boothCardRefusal(
  booth: { vendorName: string; isHubOwnerBooth?: boolean | null },
  state: SquareConnectionState
): string | null {
  if (state === 'CONNECTED') return null;
  if (booth.isHubOwnerBooth) {
    return state === 'RECONNECT'
      ? "Square needs you to sign in again before your own items can be paid by card. Connect Square in Settings under Payments, or take cash."
      : 'Connect Square in Settings under Payments to take cards for your own items, or take cash.';
  }
  return state === 'RECONNECT'
    ? `Booth "${booth.vendorName}" can't take cards right now. Its owner needs to connect Square again on their booth page. Take cash, or take its items off this sale.`
    : `Booth "${booth.vendorName}" can't take cards yet. Its owner has not connected Square. Take cash, or take its items off this sale.`;
}
