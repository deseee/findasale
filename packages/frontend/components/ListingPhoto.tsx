import React, { useEffect, useRef, useState } from 'react';
import { getSaleImageUrl } from '../lib/imageUtils';

/**
 * Sale photo box for the city / this-weekend listing pages. Imported photos go through the
 * image proxy; a missing photo, or one that fails to load, shows the same "No photo" box.
 */
export default function ListingPhoto({ photoUrl, alt }: { photoUrl: string | null | undefined; alt: string }) {
  const src = getSaleImageUrl(photoUrl?.trim());
  const imgRef = useRef<HTMLImageElement>(null);
  // Holds the address that failed, not a flag, so a new photo gets a fresh try.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  // A server-rendered <img> can fail before React attaches onError; that event never fires again.
  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth === 0) setFailedSrc(src);
  }, [src]);

  if (!src || failedSrc === src) {
    return (
      <div className="aspect-video w-full bg-warm-100 dark:bg-gray-800 flex items-center justify-center">
        <span className="text-warm-400 dark:text-gray-400 text-sm">No photo</span>
      </div>
    );
  }

  return (
    <div className="aspect-video w-full overflow-hidden bg-warm-100 dark:bg-gray-800">
      <img
        ref={imgRef}
        src={src}
        alt={alt}
        className="w-full h-full object-cover"
        loading="lazy"
        onError={() => setFailedSrc(src)}
      />
    </div>
  );
}
