import { Request, Response } from 'express';
import { geocodeAddressWithStatus, US_STATE_NAMES } from '../services/geocodingService';
import { NominatimUnavailableError, searchNominatim } from '../services/nominatimClient';
import { postalTown } from '../services/postalTown';
import { geocodedTown } from '../utils/geocodedTown';

// Reverse lookup: full state name -> USPS 2-letter code, built once from the
// existing US_STATE_NAMES map (geocodingService.ts) so we don't hand-maintain
// a second 50-state table. Nominatim's addressdetails.state comes back as a
// full name ("Michigan"), but hub/sale schemas validate state as max 2 chars.
const STATE_NAME_TO_CODE: Record<string, string> = Object.entries(US_STATE_NAMES).reduce(
  (acc, [code, name]) => {
    acc[name.trim().toLowerCase()] = code;
    return acc;
  },
  {} as Record<string, string>
);

function stateNameToCode(stateName: string | undefined): string {
  if (!stateName) return '';
  return STATE_NAME_TO_CODE[stateName.trim().toLowerCase()] || '';
}

export const geocodeAddress = async (req: Request, res: Response) => {
  try {
    const { address, city, state, zip } = req.query;

    if (!address || !city || !state) {
      return res.status(400).json({ message: 'address, city, and state are required' });
    }

    const { result, status } = await geocodeAddressWithStatus(String(address), String(city), String(state), zip ? String(zip) : null);
    if (result) return res.json({ lat: result.lat, lng: result.lng, displayName: result.displayName });
    if (status === 'not_found') {
      return res.status(404).json({ message: 'Address not found. Please check the address and try again.' });
    }
    return res.status(500).json({ message: 'Geocoding service temporarily unavailable. Please try again.' });
  } catch (error: any) {
    console.error('Geocoding error:', error.message);
    res.status(500).json({ message: 'Geocoding service temporarily unavailable. Please try again.' });
  }
};

// GET /api/geocode/autocomplete?q=<free text>&countrycodes=us
// Backs AddressAutocomplete.tsx's live suggestion dropdown (hub create/manage,
// create-sale wizard address step). This route did not previously exist --
// every request 404'd and the frontend silently swallowed the error, so no
// AddressAutocomplete picker on the site has ever returned real suggestions.
//
// OpenStreetMap's usage policy doesn't allow autocomplete on its public server (operations.osmfoundation.org/policies/
// nominatim), so until this has a provider of its own it asks as little as it can: AddressAutocomplete.tsx asks only after
// a pause in the typing, and the same text is never asked twice in a week, whoever types it.
const SUGGESTION_MIN_LENGTH = 6; // the same as in AddressAutocomplete.tsx
const SUGGESTION_PATIENCE_MS = 4000;
const SUGGESTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SUGGESTION_CACHE_MAX = 5000;
/** Promises, so that a question still being answered is shared too. Failed ones are taken out again. */
const suggestionCache = new Map<string, { at: number; hits: Promise<any[]> }>();

function suggestionHits(q: string, countrycodes: string): Promise<any[]> {
  const key = `${countrycodes}|${q}`.toLowerCase();
  const cached = suggestionCache.get(key);
  if (cached && Date.now() - cached.at < SUGGESTION_TTL_MS) return cached.hits;
  const hits = searchNominatim({ q, addressdetails: 1, limit: 5, countrycodes }, 'page', SUGGESTION_PATIENCE_MS);
  suggestionCache.delete(key); // so that it goes to the end of the map: the first key is always the oldest
  if (suggestionCache.size >= SUGGESTION_CACHE_MAX) suggestionCache.delete(suggestionCache.keys().next().value as string);
  suggestionCache.set(key, { at: Date.now(), hits });
  hits.catch(() => suggestionCache.delete(key));
  return hits;
}

export const autocompleteAddress = async (req: Request, res: Response) => {
  try {
    const { q, countrycodes } = req.query;

    const text = typeof q === 'string' ? q.trim().replace(/\s+/g, ' ') : '';
    if (text.length < SUGGESTION_MIN_LENGTH) {
      return res.json([]);
    }

    const results = await suggestionHits(text, typeof countrycodes === 'string' && countrycodes ? countrycodes : 'us');

    const suggestions = await Promise.all(results.map(async (item: any) => {
      const addr = item.address || {};
      const streetLine = [addr.house_number, addr.road].filter(Boolean).join(' ');
      const city = geocodedTown(addr, text, await postalTown(addr, text));
      const stateCode = stateNameToCode(addr.state);

      return {
        display_name: item.display_name,
        lat: item.lat,
        lon: item.lon,
        address: streetLine,
        city,
        state: stateCode,
        postcode: addr.postcode || '',
      };
    }));

    return res.json(suggestions);
  } catch (error: any) {
    // Not an empty list: that reads as "No addresses found". AddressAutocomplete.tsx says to type the address instead.
    if (!(error instanceof NominatimUnavailableError)) console.error('Autocomplete error:', error.message);
    return res.status(503).json({ code: 'ADDRESS_SUGGESTIONS_BUSY', message: 'Address suggestions are busy right now. You can type the address yourself.' });
  }
};
