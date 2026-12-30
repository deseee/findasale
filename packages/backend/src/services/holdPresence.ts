import { prisma } from '../lib/prisma';
import { haversineDistance } from '../lib/placesService';

/**
 * Hold rules an organizer can switch on: the shopper shares their location, or scans the sale's check-in code.
 *
 * The posted code opens the sale's check-in page, so a scan is on record as this shopper's own check-in at this sale. A code
 * value in the hold request itself says nothing and is not read.
 */
export const HOLD_LOCATION_REQUIRED = {
  message: 'We need your location to place this hold. Turn on location services and try again.',
  code: 'LOCATION_REQUIRED',
};
export const HOLD_SCAN_REQUIRED = {
  message: 'Scan the check-in QR code at the sale first, then place your hold.',
  code: 'QR_CHECKIN_REQUIRED',
};
const HOLD_SCAN_NEEDS_LOCATION = {
  message: 'You are checked in, but we could not confirm you are at the sale. Turn on location services and try again.',
  code: 'LOCATION_REQUIRED',
};
const HOLD_SCAN_TOO_FAR = {
  message: 'You need to be at the sale to place this hold.',
  code: 'OUT_OF_RANGE',
};

/** A check-in counts for the day of the visit. The check-in page refreshes it once per calendar day. */
const CHECKIN_VALID_MS = 24 * 60 * 60 * 1000;
/** Same reach as the check-in itself: 500 m plus up to 100 m of GPS error. */
const AT_SALE_RADIUS_M = 600;

export type HoldPresence = { ok: true; checkinId: string } | { ok: false; body: { message: string; code: string } };

export async function checkHoldScan(
  userId: string,
  sale: { id: string; lat?: number | null; lng?: number | null },
  position: { lat?: number; lng?: number },
  now: Date = new Date(),
): Promise<HoldPresence> {
  const checkin = await prisma.saleCheckin.findUnique({
    where: { saleId_userId: { saleId: sale.id, userId } },
    select: { id: true, latitude: true, longitude: true, checkinAt: true },
  });
  if (!checkin || now.getTime() - checkin.checkinAt.getTime() > CHECKIN_VALID_MS) return { ok: false, body: HOLD_SCAN_REQUIRED };

  // A sale without a map position has nothing to compare with.
  const { lat: saleLat, lng: saleLng } = sale;
  if (saleLat == null || saleLng == null) return { ok: true, checkinId: checkin.id };
  const near = (lat: number, lng: number) => haversineDistance(lat, lng, saleLat, saleLng) <= AT_SALE_RADIUS_M;
  // The check-in page stores 0, 0 when the browser shared no location. The hold may then bring it.
  if (near(checkin.latitude, checkin.longitude)) return { ok: true, checkinId: checkin.id };
  if (position.lat === undefined || position.lng === undefined) return { ok: false, body: HOLD_SCAN_NEEDS_LOCATION };
  return near(position.lat, position.lng) ? { ok: true, checkinId: checkin.id } : { ok: false, body: HOLD_SCAN_TOO_FAR };
}
