import React, { useEffect, useRef } from 'react';

/**
 * Brings what a page has to say into view when it takes the place of a longer page. Whoever was reading further down would
 * otherwise be left looking at an empty part of it, above which the message stands.
 * After a reload the browser goes back to the old place by itself, and sometimes only once everything has loaded, so it is
 * told not to for this page, and the message is brought back into view once more then.
 */
const ScrollIntoView: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const show = () => {
      const place = box.current?.getBoundingClientRect?.();
      if (!place || (place.top >= 0 && place.bottom <= window.innerHeight)) return;
      box.current?.scrollIntoView?.({ block: 'center' });
    };
    const before = window.history.scrollRestoration;
    window.history.scrollRestoration = 'manual';
    show();
    if (document.readyState !== 'complete') window.addEventListener('load', show, { once: true });
    return () => {
      window.removeEventListener('load', show);
      window.history.scrollRestoration = before;
    };
  }, []);
  return <div ref={box}>{children}</div>;
};

export default ScrollIntoView;
