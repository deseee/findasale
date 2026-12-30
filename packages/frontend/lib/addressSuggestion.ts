/** The two lines of an address suggestion (components/AddressAutocomplete.tsx). Tested in lib/__tests__/addressSuggestion.test.ts. */
export interface AddressSuggestion {
  displayName: string;
  lat: number;
  lng: number;
  address: string;
  city: string;
  state: string;
  zip: string;
}

/**
 * The street with its number, and under it the city, state and ZIP: what a pick fills in. The geocoder's own text begins
 * "219, East Michigan Avenue, …", or with the name of a shop at that address, which goes before the city then. A town or a
 * park has no street, and keeps the geocoder's text.
 */
export function suggestionLines({ displayName, address, city, state, zip }: AddressSuggestion): [string, string] {
  const [first, ...rest] = displayName.split(',').map((part) => part.trim());
  if (!address) return [first, rest.join(', ')];
  const name = address === first || address.startsWith(`${first} `) || address.endsWith(` ${first}`) ? '' : first;
  const place = [name, city, `${state} ${zip}`.trim()].filter(Boolean).join(', ');
  return [address, city ? place : rest.filter((part) => !address.endsWith(part)).join(', ')];
}
