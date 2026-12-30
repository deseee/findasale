/**
 * Small notice under or over a photo that may show a person. It asks, it never blocks: the photo is already
 * uploading, focus stays where it was, and doing nothing keeps the photo.
 */
import React, { useRef } from 'react';
import type { PersonCheck } from '../hooks/usePersonCheck';
import { SteadyTap } from '../lib/steadyTap';

interface PersonNoticeProps {
  check: PersonCheck;
  /** Removes the photo so it can be taken again. */
  onRetake: (key: string) => void;
  /** "Retake" for the camera; picked files say what happens instead. */
  retakeLabel?: string;
  className?: string;
}

const PersonNotice: React.FC<PersonNoticeProps> = ({ check, onRetake, retakeLabel = 'Retake', className = '' }) => {
  const { notice, waiting, wentQuiet } = check;
  const taps = useRef(new SteadyTap()).current;
  taps.show(notice?.key ?? null);
  const text = notice
    ? `There may be a person in this photo${waiting > 1 ? ` (1 of ${waiting})` : ''}`
    : wentQuiet
    ? "OK, we'll stop asking about people in your photos for now."
    : '';

  // The status line stays in the page while empty, so screen readers announce it when it fills.
  return (
    <div
      // Over the camera, a tap here must not reach the viewfinder, which would refocus on the button.
      onTouchEnd={(e) => e.stopPropagation()}
      className={
        text
          ? `${className} flex items-start gap-3 rounded-lg border border-warm-300 dark:border-gray-600 bg-white dark:bg-gray-800 p-3 shadow-lg text-left`
          : 'sr-only'
      }
    >
      {notice && (
        // eslint-disable-next-line @next/next/no-img-element -- a blob URL, which next/image can't load
        <img src={notice.previewUrl} alt="" className="w-14 h-14 flex-shrink-0 rounded object-cover" />
      )}
      <div className="flex-1 min-w-0">
        <p role="status" className="text-sm font-medium text-warm-900 dark:text-warm-100">
          {text}
        </p>
        {notice && (
          <div className="mt-2 flex gap-2" onPointerDown={() => taps.press()}>
            <button
              type="button"
              onClick={() => taps.accepts() && onRetake(notice.key)}
              className="flex-1 min-h-[44px] px-3 rounded-lg text-sm font-medium bg-warm-100 dark:bg-gray-700 text-warm-900 dark:text-warm-100 hover:bg-warm-200 dark:hover:bg-gray-600 transition-colors"
            >
              {retakeLabel}
            </button>
            <button
              type="button"
              onClick={() => taps.accepts() && check.keep(notice.key)}
              className="flex-1 min-h-[44px] px-3 rounded-lg text-sm font-medium bg-amber-700 hover:bg-amber-800 text-white transition-colors"
            >
              Keep it
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default PersonNotice;
