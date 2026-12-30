/** The browser's own "leave this page?" question on closing or reloading the tab, for as long as `pending` says yes. */
import { useEffect, useRef } from 'react';

export function useLeaveWarning(pending: () => boolean) {
  const latest = useRef(pending);
  latest.current = pending;
  useEffect(() => {
    const ask = (e: BeforeUnloadEvent) => {
      if (!latest.current()) return;
      e.preventDefault();
      // Some browsers still need a return value to show their question.
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, []);
}
