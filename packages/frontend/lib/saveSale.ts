/**
 * Saving a sale whose map position isn't known (lib/typedAddress.ts): lat and lng are sent as null, which tells the server to
 * drop the old position and look the address up. For some minutes in a release this page can meet a server from before that,
 * which refuses the null and would keep the old position. Then the address is looked up here and saved with what was found.
 * Tested in lib/__tests__/saveSale.test.ts.
 */
interface SaleBody {
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  lat?: number | null;
  lng?: number | null;
  /** Refused with SALE_NOT_DRAFT once the sale is published. */
  onlyIfDraft?: boolean;
}
interface Api {
  put: (url: string, body: any) => Promise<{ data: any }>;
  get: (url: string, config: { params: any }) => Promise<{ data: any }>;
}

export const OLD_PIN_KEPT = "Saved, but we couldn't find the new address on the map yet, so the map may still show the old one.";

const refusesNoPosition = (err: any, { lat, lng }: SaleBody) =>
  (lat === null || lng === null) && err?.response?.status === 400 && Array.isArray(err.response.data?.errors) &&
  err.response.data.errors.some((e: any) => e?.path?.[0] === 'lat' || e?.path?.[0] === 'lng');

/** PUT /sales/:id. `oldPinKept`: saved, but nobody could look the new address up, and the server doesn't know (OLD_PIN_KEPT). */
export async function saveSale(api: Api, id: string, body: SaleBody): Promise<{ data: any; oldPinKept: boolean }> {
  try {
    return { data: (await api.put(`/sales/${id}`, body)).data, oldPinKept: false };
  } catch (err) {
    if (!refusesNoPosition(err, body)) throw err;
  }
  const { lat: _lat, lng: _lng, ...rest } = body;
  const { address, city, state, zip } = rest;
  let pin: { lat?: number; lng?: number } = {};
  if (address && city && state) {
    try {
      const { data } = await api.get('/geocode', { params: { address, city, state, zip } });
      if (typeof data?.lat === 'number' && typeof data?.lng === 'number') pin = { lat: data.lat, lng: data.lng };
    } catch {
      // Not found or busy: the address is saved all the same.
    }
  }
  const { data } = await api.put(`/sales/${id}`, { ...rest, ...pin });
  return { data, oldPinKept: pin.lat === undefined && !!address && data?.lat != null };
}
