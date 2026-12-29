import { useEffect, useState } from 'react';

/**
 * The visitor's current time, or null until the page has mounted.
 *
 * Pages that are statically generated or CDN-cached are rendered on the server
 * hours (sometimes days) before a browser hydrates them. Calling `new Date()`
 * during render makes the two disagree as soon as a sale starts or ends in
 * between, and React reports a hydration error. Every render the server and the
 * first client render share therefore sees null (show no time-based badge), and
 * the real time arrives right after mount.
 */
export function useClientNow(): Date | null {
  const [clientNow, setClientNow] = useState<Date | null>(null);
  useEffect(() => {
    setClientNow(new Date());
  }, []);
  return clientNow;
}

export default useClientNow;
