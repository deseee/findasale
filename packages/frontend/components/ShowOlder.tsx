/** The button under a list of sold purchases that brings the next 100. Nothing when there are no older ones. */
import React from 'react';
import type { useEarnings } from '../hooks/useEarnings';

type List = Pick<ReturnType<typeof useEarnings>, 'hasOlder' | 'showOlder' | 'isLoadingOlder' | 'olderFailed'>;

export default function ShowOlder({ list }: { list: List }) {
  if (!list.hasOlder) return null;
  return (
    <div className="mt-3 text-center">
      {list.olderFailed && !list.isLoadingOlder && (
        <p role="alert" className="mb-2 text-sm text-red-700 dark:text-red-300">The older sales could not be loaded. Please try again.</p>
      )}
      <button
        type="button"
        onClick={list.showOlder}
        disabled={list.isLoadingOlder}
        className="min-h-[44px] px-4 text-sm font-medium border border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-100 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
      >
        {list.isLoadingOlder ? 'Loading older sales...' : 'Show older sales'}
      </button>
    </div>
  );
}
