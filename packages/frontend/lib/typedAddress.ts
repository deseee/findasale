/**
 * An address typed by hand into the one-line hub address field, for when no suggestion was picked. A hub can't be saved
 * without a position, so the typed line is looked up on Save. Tested in lib/__tests__/typedAddress.test.ts.
 */
export interface AddressParts {
  address: string;
  city: string;
  state: string;
  zip: string;
}

export const TYPED_ADDRESS_HINT = 'Please type the full address, like 123 Main St, Grand Rapids, MI 49503';

/**
 * "123 Main St, Grand Rapids, MI 49503" in parts. A picked suggestion leaves only the street in the field, so a line that is
 * just a street ("123 Main St Unit 4") keeps the city, state and ZIP already on file. Null when there is no city or state.
 */
export function splitTypedAddress(line: string, onFile: Omit<AddressParts, 'address'>): AddressParts | null {
  const parts = line.trim().replace(/,?\s*(USA|US|United States|Canada)\.?$/i, '').split(',').map((p) => p.trim()).filter(Boolean);
  const region = /^([A-Za-z]{2})\.?(?:\s+([0-9A-Za-z][0-9A-Za-z -]{2,9}))?$/.exec(parts[parts.length - 1] ?? '');
  if (region && parts.length >= 3) {
    return {
      address: parts.slice(0, -2).join(', '),
      city: parts[parts.length - 2],
      state: region[1].toUpperCase(),
      zip: region[2] ?? '',
    };
  }
  if (parts.length === 0 || region || !onFile.city || !onFile.state) return null;
  return { address: parts.join(', '), city: onFile.city, state: onFile.state, zip: onFile.zip };
}

/** The typed address with its position, or what to tell the organizer. `get` is api.get. */
export async function locateTypedAddress(
  line: string,
  onFile: Omit<AddressParts, 'address'>,
  get: (url: string, config: { params: AddressParts }) => Promise<{ data: any }>
): Promise<(AddressParts & { lat: number; lng: number }) | { problem: string }> {
  const parts = splitTypedAddress(line, onFile);
  if (!parts) return { problem: TYPED_ADDRESS_HINT };
  try {
    const { data } = await get('/geocode', { params: parts });
    if (typeof data?.lat === 'number' && typeof data?.lng === 'number') return { ...parts, lat: data.lat, lng: data.lng };
    return { problem: TYPED_ADDRESS_HINT };
  } catch (err: any) {
    if (err?.response?.status === 404) return { problem: `We couldn't find that address. ${TYPED_ADDRESS_HINT}` };
    return { problem: 'Address lookup is busy right now. Please try again in a few minutes.' };
  }
}
