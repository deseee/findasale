/**
 * "Where did it sell?" as one-tap choices, for marking items sold. Optional: nothing chosen saves "Not recorded".
 * The marketplaces the items are live on come first; the others are behind "More".
 */
import React, { useState } from 'react';
import { channelLabel, soldChannelChoices } from '../lib/soldDetails';

interface SoldChannelPickerProps {
  /** Channels the items are live on (lib/soldDetails liveChannels / channelsFromStatusKeys). */
  live: string[];
  value: string | null;
  onChange: (channel: string | null) => void;
  disabled?: boolean;
}

const SoldChannelPicker: React.FC<SoldChannelPickerProps> = ({ live, value, onChange, disabled }) => {
  const [showMore, setShowMore] = useState(false);
  const { first, more } = soldChannelChoices(live);
  const shown = showMore || (value !== null && more.includes(value)) ? [...first, ...more] : first;
  return (
    <fieldset disabled={disabled}>
      <legend className="block text-sm font-medium text-warm-700 dark:text-warm-300 mb-2">Where did it sell? (optional)</legend>
      <div className="flex flex-wrap gap-2">
        {shown.map((c) => (
          <button
            key={c}
            type="button"
            aria-pressed={value === c}
            onClick={() => onChange(value === c ? null : c)}
            className={`px-3 py-1.5 rounded-full border text-sm font-medium transition-colors disabled:opacity-50 ${
              value === c
                ? 'bg-amber-600 border-amber-600 text-white'
                : 'bg-white dark:bg-gray-800 border-warm-300 dark:border-gray-600 text-warm-700 dark:text-warm-300 hover:bg-warm-100 dark:hover:bg-gray-700'
            }`}
          >
            {channelLabel(c)}
          </button>
        ))}
        {shown.length === first.length && (
          <button
            type="button"
            onClick={() => setShowMore(true)}
            className="px-2 py-1.5 text-sm text-warm-600 dark:text-warm-300 underline underline-offset-2 disabled:opacity-50"
          >
            More
          </button>
        )}
      </div>
    </fieldset>
  );
};

export default SoldChannelPicker;
