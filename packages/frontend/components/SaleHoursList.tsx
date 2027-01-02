/**
 * The days and hours of a sale on its page: one row per day with its opening and closing time. A sale of more days has an
 * overall start and end only, and those two alone ("Saturday 9:00 AM", "Sunday 3:00 PM") read as if Saturday had no closing time.
 * When the hours of the days aren't known, the two rows say that they are the start and the end (saleDayWindows in
 * lib/saleDates.ts).
 */
import React from 'react';
import {
  dayKeyIn,
  formatSaleDate,
  formatSaleTime,
  isOneDaySale,
  saleDayKey,
  saleDayWindows,
  saleTimeZoneOf,
  type SaleDateField,
  type SaleWithDays,
} from '../lib/saleDates';

interface Row {
  key: string;
  /** "2027-02-20" */
  day: string;
  label: string;
  hours: string;
}

const LONG_DAY: Intl.DateTimeFormatOptions = { weekday: 'long', month: 'long', day: 'numeric' };
const range = (from: string, to: string) => (from && to && from !== to ? `${from} – ${to}` : from || to);

function rowsOf(sale: SaleWithDays): Row[] {
  const windows = saleDayWindows(sale);
  if (windows) {
    return windows.map(({ startsAt, endsAt }) => {
      const day = { startDate: startsAt, endDate: endsAt, saleTimeZone: saleTimeZoneOf(sale), datesAreDayOnly: false };
      return {
        key: startsAt,
        day: saleDayKey(day, 'startDate'),
        label: formatSaleDate(day, 'startDate', LONG_DAY),
        hours: range(formatSaleTime(day, 'startDate'), formatSaleTime(day, 'endDate')),
      };
    });
  }
  const row = (field: SaleDateField, hours: string): Row => ({ key: field, day: saleDayKey(sale, field), label: formatSaleDate(sale, field, LONG_DAY), hours });
  const [opens, closes] = [formatSaleTime(sale, 'startDate'), formatSaleTime(sale, 'endDate')];
  if (isOneDaySale(sale)) return [row('startDate', range(opens, closes))];
  return [row('startDate', opens && `Starts ${opens}`), row('endDate', closes && `Ends ${closes}`)];
}

/** `now` is null until the page runs in the browser: the server doesn't know which day it is for the reader. */
export default function SaleHoursList({ sale, now }: { sale: SaleWithDays; now: Date | null }) {
  const timeZone = saleTimeZoneOf(sale);
  const today = now && dayKeyIn(now, timeZone);
  const windows = saleDayWindows(sale);
  const zoneName = windows && new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
    .formatToParts(new Date(windows[0].startsAt)).find((p) => p.type === 'timeZoneName')?.value;
  return (
    <>
      {rowsOf(sale).map(({ key, day, label, hours }) => {
        const isToday = day === today;
        return (
          <div key={key} className="flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-md" style={{ background: isToday ? 'rgba(200,85,43,0.10)' : 'transparent', border: isToday ? '1px solid rgba(200,85,43,0.18)' : '1px solid transparent' }}>
            <span className={`flex items-center gap-2 ${isToday ? 'font-medium text-[#C2410C] dark:text-[#E97C4D]' : ''}`}>
              {isToday && <span className="w-1.5 h-1.5 rounded-full bg-[#C2410C] dark:bg-[#E97C4D] inline-block" />}
              {label}
            </span>
            {hours && (
              <span className={`text-xs text-right ${isToday ? 'text-[#C2410C] dark:text-[#E97C4D]' : 'text-[rgba(26,24,20,0.5)] dark:text-[rgba(242,240,234,0.5)]'}`} style={{ fontFamily: 'ui-monospace, monospace' }}>
                {hours}
              </span>
            )}
          </div>
        );
      })}
      {zoneName && (
        <p className="text-xs px-2.5 text-[rgba(26,24,20,0.62)] dark:text-[rgba(242,240,234,0.55)]">Times shown in {zoneName}</p>
      )}
    </>
  );
}
