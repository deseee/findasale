import React, { useState } from 'react';
import { format, parseISO } from 'date-fns';
import { useToast } from './ToastContext';
import api from '../lib/api';
import { formatPublicLocation } from '@/lib/seo/publicSaleLocation';
import { isDayOnly, saleDayKey } from '@/lib/saleDates';

interface AddToCalendarButtonProps {
  saleId: string;
  title: string;
  startDate: string; // ISO string
  endDate: string; // ISO string
  address: string;
  city: string;
  state: string;
  description?: string;
  /** The hours of every day (saleDayWindows in lib/saleDates.ts), null when they aren't known. Two or more => one event per day. */
  days: { startsAt: string; endsAt: string }[] | null;
  /** From the API: the dates are days with no time, so the event is all day. */
  datesAreDayOnly?: boolean;
}

const AddToCalendarButton: React.FC<AddToCalendarButtonProps> = ({
  saleId,
  title,
  startDate,
  endDate,
  address,
  city,
  state,
  description,
  days,
  datesAreDayOnly,
}) => {
  const { showToast } = useToast();
  const [isDownloading, setIsDownloading] = useState(false);

  // Server route (public, RFC 5545, honors the TEAMS watermark-removal policy). In the browser the API
  // base is the same-origin /api proxy, so this is a plain link that also works with right-click / open.
  const calendarUrl = `${api.defaults.baseURL || '/api'}/sales/${encodeURIComponent(saleId)}/calendar.ics`;

  // Fallback only: used when the server calendar route cannot be reached.
  const generateICS = () => {
    const start = parseISO(startDate);
    const end = parseISO(endDate);

    // Format dates as YYYYMMDDTHHMMSSZ
    const formatDate = (date: Date) => {
      const year = date.getUTCFullYear();
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const day = String(date.getUTCDate()).padStart(2, '0');
      const hours = String(date.getUTCHours()).padStart(2, '0');
      const minutes = String(date.getUTCMinutes()).padStart(2, '0');
      const seconds = String(date.getUTCSeconds()).padStart(2, '0');
      return `${year}${month}${day}T${hours}${minutes}${seconds}Z`;
    };

    const siteUrl = typeof window !== 'undefined' ? window.location.origin : 'https://finda.sale';
    // Street address can be withheld (location privacy gate): skip empty parts, no dangling commas.
    const location = formatPublicLocation({ address, city, state });
    const descriptionLines = [
      description,
      `View at ${siteUrl}/sales/${saleId}`,
      '',
      'Find more sales at https://finda.sale'
    ].filter(Boolean);
    const eventDescription = descriptionLines.join('\n');

    // RFC 5545 TEXT escaping + CRLF line endings (the server route does folding as well; this is
    // only the offline fallback).
    const esc = (v: string) =>
      (v || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
    // One event per sale day when the sale has per-day hours (same rule as the server route).
    const dayWindows = (days ?? [])
      .map((d) => ({ start: parseISO(d.startsAt), end: parseISO(d.endsAt) }))
      .filter((w) => !isNaN(w.start.getTime()) && !isNaN(w.end.getTime()) && w.end > w.start);
    const windows = dayWindows.length >= 2 ? dayWindows : [{ start, end }];
    const multiDay = windows.length >= 2;
    const sale = { startDate, endDate, state, datesAreDayOnly };
    const allDay = !multiDay && isDayOnly(sale, 'startDate');
    const overDays = !multiDay && end.getTime() - start.getTime() > 24 * 60 * 60 * 1000;
    // An all-day event ends on the day after its last one.
    const dayAfterEnd = () => formatDate(new Date(Date.parse(saleDayKey(sale, 'endDate')) + 24 * 60 * 60 * 1000)).slice(0, 8);
    const events = windows.flatMap((w, i) => [
      'BEGIN:VEVENT',
      i === 0 ? `UID:sale-${saleId}@finda.sale` : `UID:sale-${saleId}-${formatDate(w.start).slice(0, 8)}@finda.sale`,
      `DTSTAMP:${formatDate(new Date())}`,
      ...(allDay
        ? [`DTSTART;VALUE=DATE:${formatDate(w.start).slice(0, 8)}`, `DTEND;VALUE=DATE:${dayAfterEnd()}`, 'TRANSP:TRANSPARENT']
        : [`DTSTART:${formatDate(w.start)}`, `DTEND:${formatDate(w.end)}`]),
      ...(multiDay || allDay || overDays ? ['SEQUENCE:1'] : []),
      `SUMMARY:${esc(title)}`,
      `DESCRIPTION:${esc(eventDescription)}`,
      `LOCATION:${esc(location)}`,
      `URL:${siteUrl}/sales/${saleId}`,
      'END:VEVENT',
    ]);
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//FindA.Sale//Sales//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      ...events,
      'END:VCALENDAR',
      '',
    ].join('\r\n');

    return ics;
  };

  const downloadBlob = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    const element = document.createElement('a');
    element.setAttribute('href', url);
    element.setAttribute('download', `${title.replace(/\s+/g, '-')}-${saleId}.ics`);
    document.body.appendChild(element);
    element.click();
    document.body.removeChild(element);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const downloadFallbackICS = () => {
    const element = document.createElement('a');
    element.setAttribute('href', 'data:text/calendar;charset=utf-8,' + encodeURIComponent(generateICS()));
    element.setAttribute('download', `${title.replace(/\s+/g, '-')}-${saleId}.ics`);
    document.body.appendChild(element);
    element.click();
    document.body.removeChild(element);
  };

  const handleDownloadICS = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (isDownloading) return;
    setIsDownloading(true);
    try {
      let downloaded = false;
      try {
        const res = await fetch(calendarUrl, { credentials: 'omit' });
        if (res.ok) {
          downloadBlob(await res.blob());
          downloaded = true;
        }
      } catch (serverErr) {
        console.warn('Calendar route unavailable, using local fallback:', serverErr);
      }
      if (!downloaded) downloadFallbackICS();
      showToast('Calendar event downloaded!', 'success');
    } catch (error) {
      console.error('Calendar download error:', error);
      showToast('Failed to download calendar event', 'error');
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <a
      href={calendarUrl}
      onClick={handleDownloadICS}
      download
      aria-busy={isDownloading}
      className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-lg border border-gray-300 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 font-medium text-sm transition-colors ${isDownloading ? 'opacity-60 pointer-events-none' : ''}`}
      aria-label="Download calendar event for this sale"
    >
      📆 Add to Calendar
    </a>
  );
};

export default AddToCalendarButton;
