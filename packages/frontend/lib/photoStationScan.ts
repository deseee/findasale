/**
 * Photo station scan: one scan per visit to the page. The page runs its effect again on every state change, and the
 * scan itself changes state, so "has this visit already started its scan?" is kept here and not in React state.
 */
export interface ScanVisit {
  /** The sale whose scan has started on this visit. */
  startedFor: string | null;
}

export const newScanVisit = (): ScanVisit => ({ startedFor: null });

export interface ScanCallbacks {
  /** The browser is being asked where the shopper is. */
  onAsking: () => void;
  /** Location is known: send the scan. */
  onPosition: (coords: { lat: number; lng: number }) => void;
  /** No location: permission refused, not supported or not found in time. */
  onNoLocation: () => void;
}

/** Asks for the location and hands it over. The time limit starts once the shopper has answered the browser's question. */
export function askLocation(geolocation: Pick<Geolocation, 'getCurrentPosition'> | undefined, callbacks: ScanCallbacks): void {
  if (!geolocation) {
    callbacks.onNoLocation();
    return;
  }
  callbacks.onAsking();
  geolocation.getCurrentPosition(
    (position) => callbacks.onPosition({ lat: position.coords.latitude, lng: position.coords.longitude }),
    () => callbacks.onNoLocation(),
    { timeout: 20000 }
  );
}

/** Starts the scan of this visit. Every later call for the same sale does nothing. */
export function scanOnce(
  visit: ScanVisit,
  saleId: string,
  geolocation: Pick<Geolocation, 'getCurrentPosition'> | undefined,
  callbacks: ScanCallbacks
): boolean {
  if (visit.startedFor === saleId) return false;
  visit.startedFor = saleId;
  askLocation(geolocation, callbacks);
  return true;
}
