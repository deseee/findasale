import React, { useEffect, useRef, useState } from 'react';

interface PhotoOrPlaceholderProps {
  src: string | null | undefined;
  alt: string;
  /** For the picture: its size, fit and hover. */
  className?: string;
  /** For the box shown instead: its size, when the parent has none. */
  placeholderClassName?: string;
}

/** An item's photo. Without one, or when it does not load, the site's placeholder in place of the browser's empty box. */
export default function PhotoOrPlaceholder({ src, alt, className = '', placeholderClassName = 'w-full h-full' }: PhotoOrPlaceholderProps) {
  const imgRef = useRef<HTMLImageElement>(null);
  // Holds the address that failed, not a flag, so a new photo gets a fresh try
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  // A server-rendered <img> can fail before React attaches onError; that event never fires again
  useEffect(() => {
    const el = imgRef.current;
    if (src && el && el.complete && el.naturalWidth === 0) setFailedSrc(src);
  }, [src]);

  if (!src || failedSrc === src) {
    return (
      <div className={`${placeholderClassName} flex flex-col items-center justify-center gap-2 bg-warm-100 dark:bg-gray-700`}>
        <img src="/images/placeholder.svg" alt="" width={48} height={48} className="opacity-60" />
        <span className="text-sm text-warm-600 dark:text-gray-300">No photo</span>
      </div>
    );
  }
  return <img key={src} ref={imgRef} src={src} alt={alt} className={className} onError={() => setFailedSrc(src)} />;
}
