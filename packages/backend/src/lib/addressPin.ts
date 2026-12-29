/**
 * A map position (pin) belongs to exactly the street, city, state and ZIP it was found for. When a save changes the address
 * without bringing a new position, the old one goes and the address is looked up (services/pinLookupService.ts).
 * The forms keep the same rule in frontend/lib/typedAddress.ts.
 */
export interface AddressFields {
  address?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
}
interface Position {
  lat?: number | null;
  lng?: number | null;
}

const FIELDS = ['address', 'city', 'state', 'zip'] as const;
const norm = (s: string | null | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** Whether the parts given in `next` make it another address. Parts left out stay as they are; case and spacing don't count. */
export const addressChanged = (before: AddressFields, next: AddressFields) =>
  FIELDS.some((f) => next[f] !== undefined && norm(next[f]) !== norm(before[f]));

/**
 * The lat and lng to save with an update: the ones sent, null when the address changes without them, and nothing when the
 * address stays, so that a position found or placed by hand meanwhile isn't lost.
 */
export function pinToSave(before: AddressFields, next: AddressFields & Position): { lat?: number | null; lng?: number | null } {
  if (typeof next.lat === 'number' && typeof next.lng === 'number') return { lat: next.lat, lng: next.lng };
  return addressChanged(before, next) ? { lat: null, lng: null } : {};
}

/** An address without its city or state can't be found on the map by anyone, now or later. */
export const lacksCity = (sale: AddressFields & { isOnlineOnly?: boolean | null }) =>
  !sale.isOnlineOnly && !!norm(sale.address) && (!norm(sale.city) || !norm(sale.state));

export const ADDRESS_LACKS_CITY = {
  code: 'ADDRESS_LACKS_CITY',
  message: "Please add the city and state to the sale's address, so shoppers can find it on the map.",
};

/** An entrance pin has to be within about 2.8 miles of the sale's own position. */
export const isTooFarForEntrance = (entrance: { lat: number; lng: number }, pin: { lat: number; lng: number }) =>
  Math.hypot(entrance.lat - pin.lat, entrance.lng - pin.lng) > 0.05;
