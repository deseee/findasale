/**
 * Weather Strip Widget, Feature #236
 * Thin horizontal strip: day + icon + high/low + condition text. Shows for a live sale, and for a draft that starts within
 * 10 days. It is the average of the month, not a forecast, and it says so.
 */
import React from 'react';
import { dayKeyIn, formatSaleDate, saleDayKey, saleTimeZoneOf, type SaleDates } from '../lib/saleDates';

interface WeatherStripProps {
  sale: SaleDates & { status?: string; isOngoing?: boolean | null; city?: string };
}

/** Where the figures below are from. The strip names it: they are not those of a sale somewhere else. */
const MEASURED_IN = 'Grand Rapids, MI';

// Average per month, January first (no external API in Phase 1)
const BY_MONTH = [
  { tempHigh: 31, tempLow: 17, condition: 'Cold & snowy', icon: '❄️' },
  { tempHigh: 34, tempLow: 19, condition: 'Cold & snowy', icon: '❄️' },
  { tempHigh: 45, tempLow: 28, condition: 'Chilly', icon: '🌥️' },
  { tempHigh: 58, tempLow: 37, condition: 'Cool & breezy', icon: '🌤️' },
  { tempHigh: 70, tempLow: 48, condition: 'Mild & pleasant', icon: '☀️' },
  { tempHigh: 79, tempLow: 58, condition: 'Warm', icon: '☀️' },
  { tempHigh: 83, tempLow: 63, condition: 'Hot & sunny', icon: '☀️' },
  { tempHigh: 81, tempLow: 61, condition: 'Warm & humid', icon: '⛅' },
  { tempHigh: 74, tempLow: 53, condition: 'Pleasant', icon: '🌤️' },
  { tempHigh: 61, tempLow: 42, condition: 'Cool & crisp', icon: '🍂' },
  { tempHigh: 47, tempLow: 33, condition: 'Chilly', icon: '🌥️' },
  { tempHigh: 34, tempLow: 22, condition: 'Cold', icon: '❄️' },
];

const DAY = 86400000;

/** The day to look at: the first day of a sale that is still to come, today for one that is open. Null when there is none. */
export function weatherDay(sale: WeatherStripProps['sale'], now: Date): { day: string; isToday: boolean } | null {
  const today = dayKeyIn(now, saleTimeZoneOf(sale));
  const start = saleDayKey(sale, 'startDate');
  if (sale.isOngoing || (start && start <= today)) {
    const over = !sale.isOngoing && saleDayKey(sale, 'endDate') < today;
    return over ? null : { day: today, isToday: true };
  }
  if (!start) return null;
  return sale.status === 'PUBLISHED' || (Date.parse(start) - Date.parse(today)) / DAY <= 10 ? { day: start, isToday: false } : null;
}

/** "late December" */
export function partOfMonth(day: string): string {
  const date = Number(day.slice(8));
  const month = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  return `${date <= 10 ? 'early' : date <= 20 ? 'mid' : 'late'} ${month}`;
}

export default function WeatherStrip({ sale }: WeatherStripProps) {
  const at = weatherDay(sale, new Date());
  if (!at) return null;
  const weather = BY_MONTH[Number(at.day.slice(5, 7)) - 1];
  const label = at.isToday ? 'Today' : formatSaleDate(sale, 'startDate', { weekday: 'short', month: 'short', day: 'numeric' });

  return (
    <div className="bg-gradient-to-r from-blue-50 to-sky-50 dark:from-gray-800 dark:to-gray-700 rounded-lg px-4 py-2 flex items-center gap-3 border border-blue-100 dark:border-gray-700 w-full overflow-hidden">
      <span className="text-xl flex-shrink-0" aria-hidden="true">{weather.icon}</span>
      <div className="flex-1 flex items-center gap-x-4 gap-y-0.5 flex-wrap min-w-0">
        <span className="text-sm font-medium text-gray-700 dark:text-gray-200">{sale.city ? `${label}, ${sale.city}` : label}</span>
        <span className="text-sm text-gray-600 dark:text-gray-300 whitespace-nowrap">
          {weather.tempHigh}° / {weather.tempLow}°F
        </span>
        <span className="text-xs text-gray-600 dark:text-gray-300">{weather.condition}</span>
        <span className="basis-full text-xs text-gray-600 dark:text-gray-300">
          Typical for {partOfMonth(at.day)} in {MEASURED_IN}. Not a forecast.
        </span>
      </div>
    </div>
  );
}
