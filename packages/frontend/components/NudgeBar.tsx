import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/router';
import useNudges, { Nudge } from '../hooks/useNudges';
import { useAuth } from './AuthContext';

// Pages where a shopper stands at a sale with one button to press. The nudge waits for the next page.
const MID_TASK_PAGES = [
  '/sales/[id]/photo-station',
  '/sales/[id]/checkin',
  '/sales/[id]/treasure-hunt-qr/[clueId]',
];

const NudgeBar: React.FC = () => {
  const midTask = MID_TASK_PAGES.includes(useRouter().pathname);
  const { user } = useAuth();
  const { topNudge, loading } = useNudges(!!user);
  const [dismissed, setDismissed] = useState(false);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (topNudge && !dismissed && !midTask) {
      setVisible(true);
      const timer = setTimeout(() => {
        setVisible(false);
      }, 10000); // Auto-dismiss after 10 seconds

      return () => clearTimeout(timer);
    }
  }, [topNudge, dismissed, midTask]);

  if (!topNudge || dismissed || !visible || loading || midTask) {
    return null;
  }

  // Nudges are shopper-only features — don't show to admins or organizers
  if (user?.role === 'ADMIN' || user?.roles?.includes('ADMIN') || user?.role === 'ORGANIZER') {
    return null;
  }

  const handleDismiss = () => {
    setDismissed(true);
    setVisible(false);
  };

  const renderProgressBar = (nudge: Nudge) => {
    if (!nudge.progress) return null;

    const percentage = Math.min(
      (nudge.progress.current / nudge.progress.target) * 100,
      100
    );

    return (
      <div className="mt-2 w-full">
        <div className="relative h-2 bg-white/30 rounded-full overflow-hidden">
          <div
            className="absolute h-full bg-white transition-all duration-300"
            style={{ width: `${percentage}%` }}
          />
        </div>
        <div className="text-xs mt-1 opacity-90">
          {nudge.progress.current} / {nudge.progress.target}
        </div>
      </div>
    );
  };

  return (
    <>
    {/* Room at the end of the page while the bar is up, so whatever it lies over can be scrolled clear of it */}
    <div className="h-32 md:hidden" aria-hidden="true" />
    <div
      className={`fixed bottom-[calc(3.5rem+env(safe-area-inset-bottom,0px))] md:bottom-20 left-0 right-0 z-40 transform transition-transform duration-300 ease-out ${
        visible ? 'translate-y-0' : 'translate-y-full'
      }`}
    >
      <div className="mx-4 mb-2 md:mb-4 px-4 py-3 md:p-4 rounded-lg shadow-lg bg-gradient-to-r from-[#4f6f55] to-[#45614a] text-white dark:shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1">
            <p className="text-sm font-semibold leading-snug">{topNudge.message}</p>
            {renderProgressBar(topNudge)}
          </div>
          <button
            onClick={handleDismiss}
            className="flex-shrink-0 text-white/90 hover:text-white transition-colors p-1 -mr-1"
            aria-label="Dismiss nudge"
          >
            <svg
              className="w-5 h-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
      </div>
    </div>
    </>
  );
};

export default NudgeBar;
