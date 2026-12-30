/**
 * The opening and closing time of each day of a sale, for create-sale and edit-sale with "Same each day" off. The rows come
 * from saleDayRows (lib/saleDateForm.ts), which also checks them; a day between the first and the last can be closed.
 */
import React from 'react';
import { closesNextDayText, dayName, MAX_SALE_DAYS, saleDayProblem, type SaleDayHours } from '../lib/saleDateForm';

/**
 * Two time boxes beside each other, or below each other where they would cut off "AM": with its clock icon and padding a box
 * needs about 150px, the same as a date box.
 */
export const TIME_PAIR: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))', gap: 10 };

interface Props {
  rows: SaleDayHours[];
  /** The last day is known and not before the first. No rows then means too many days. */
  hasDates: boolean;
  onChange: (dayHours: SaleDayHours[]) => void;
  onBlur?: () => void;
  /** What is wrong with the dates or hours, once it is time to say so. A day at fault says it itself. */
  problem?: string;
  /** The look of the page's own time boxes. */
  input: { className?: string; style?: React.CSSProperties };
}

export default function SaleDayHoursFields({ rows, hasDates, onChange, onBlur, problem, input }: Props) {
  const alert = (text: string) => <p role="alert" className="text-xs mt-1 text-red-600 dark:text-red-400">{text}</p>;
  if (rows.length === 0) {
    if (problem) return alert(problem);
    return (
      <p className="text-sm opacity-70">
        {hasDates
          ? `Hours per day work for up to ${MAX_SALE_DAYS} days. Pick an earlier end date, or use the same hours each day.`
          : 'Pick the start and end date first. Then every day gets its own hours here.'}
      </p>
    );
  }
  const change = (i: number, patch: Partial<SaleDayHours>) => onChange(rows.map((row, n) => (n === i ? { ...row, ...patch } : row)));
  return (
    <div className="flex flex-col gap-4">
      {rows.map((row, i) => {
        const name = dayName(row.date);
        const wrong = problem && saleDayProblem(rows, i);
        const pastMidnight = closesNextDayText(row);
        const canClose = row.date !== rows[0].date && row.date !== rows[rows.length - 1].date;
        const time = (field: 'startTime' | 'endTime', label: string) => (
          <label className="flex flex-col gap-1 min-w-0">
            <span className="text-xs opacity-70">{label}</span>
            <input
              type="time"
              value={row[field]}
              onChange={(e) => change(i, { [field]: e.target.value })}
              onBlur={onBlur}
              aria-label={`${label}, ${name}`}
              aria-invalid={!!wrong}
              className={input.className}
              style={input.style}
            />
          </label>
        );
        return (
          <div key={`${row.date} ${i}`} role="group" aria-label={name}>
            <div className="flex items-center justify-between gap-2 min-h-[28px] mb-1">
              <span className="text-sm font-medium">{name}</span>
              {canClose && (
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={!!row.closed}
                    onChange={(e) => change(i, { closed: e.target.checked })}
                    aria-label={`Closed on ${name}`}
                    className="w-4 h-4 accent-amber-600"
                  />
                  Closed
                </label>
              )}
            </div>
            {!row.closed && (
              <div style={TIME_PAIR}>
                {time('startTime', 'Open')}
                {time('endTime', 'Close')}
              </div>
            )}
            {pastMidnight && <p role="status" className="text-xs mt-1 opacity-80">{pastMidnight}</p>}
            {wrong && alert(wrong)}
          </div>
        );
      })}
      {problem && !rows.some((_, i) => saleDayProblem(rows, i)) && alert(problem)}
    </div>
  );
}
