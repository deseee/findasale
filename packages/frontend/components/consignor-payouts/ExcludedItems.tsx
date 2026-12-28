import React from 'react';
import { ExcludedLine } from '../../lib/types/consignorSettlement';

/** Sold items that are not in the amounts owed, each with the server's plain-words reason. */
const ExcludedItems: React.FC<{ items: ExcludedLine[] }> = ({ items }) => {
  if (items.length === 0) return null;
  return (
    <details className="my-4 rounded-lg border border-warm-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
      <summary className="cursor-pointer min-h-[44px] flex items-center text-sm font-bold text-warm-900 dark:text-white">
        {items.length} sold {items.length === 1 ? 'item is' : 'items are'} not included
      </summary>
      <ul className="divide-y divide-warm-200 dark:divide-gray-700">
        {items.map((i) => (
          <li key={i.itemId} className="py-2 text-sm">
            <span className="block text-warm-900 dark:text-white break-words">{i.title}</span>
            <span className="block text-xs text-warm-600 dark:text-warm-400">{i.detail}</span>
          </li>
        ))}
      </ul>
    </details>
  );
};

export default ExcludedItems;
