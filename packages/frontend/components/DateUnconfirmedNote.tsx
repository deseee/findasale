/**
 * The short form of the sale page's "could not confirm the date" note, for sale cards and lists. A span, so it can sit
 * inside links and other inline rows. `sale` is what a list API sends (`dateUnconfirmed`) or a whole sale
 * (`scrapedMetadata.dateUnconfirmed`).
 */
import React from 'react';
import { isDateUnconfirmed, type DateConfirmation } from '../lib/saleDates';

const DateUnconfirmedNote: React.FC<{ sale: DateConfirmation; className?: string }> = ({ sale, className = '' }) =>
  isDateUnconfirmed(sale) ? (
    <span className={`block text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 ${className}`.trim()}>Check date with organizer</span>
  ) : null;

export default DateUnconfirmedNote;
