/**
 * Places a hold. Some organizers only take holds from shoppers at or near the sale. The shopper is asked for their location
 * only when the server says that this sale needs it, and the hold is then sent once more with it. Without a location the
 * server's own message is shown.
 */
import api from './api';
import { getQuickPosition, QuickPosition } from './geolocation';

export interface HoldRequest {
  itemId: string;
  saleId?: string | null;
  note?: string | null;
  latitude?: number;
  longitude?: number;
}

export const needsLocation = (err: any): boolean => err?.response?.data?.code === 'LOCATION_REQUIRED';

export async function postHold(
  hold: HoldRequest,
  send: (body: HoldRequest) => Promise<unknown> = (body) => api.post('/reservations', body),
  locate: () => Promise<QuickPosition | null> = () => getQuickPosition(10000),
): Promise<void> {
  try {
    await send(hold);
  } catch (err) {
    if (!needsLocation(err) || hold.latitude !== undefined) throw err;
    const position = await locate();
    if (!position) throw err;
    await send({ ...hold, latitude: position.latitude, longitude: position.longitude });
  }
}
