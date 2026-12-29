/**
 * Waits for `work`, but not forever: rejects with `message` after `limitMs`. The clock stands still while `isHeld` says
 * that the work itself is waiting for an answer from the organizer, and starts over once the answer is there.
 */
export function waitUnlessHeld<T>(
  work: Promise<T>,
  isHeld: () => boolean,
  { limitMs, message, tickMs = 250 }: { limitMs: number; message: string; tickMs?: number }
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let left = limitMs;
    const clock = setInterval(() => {
      left = isHeld() ? limitMs : left - tickMs;
      if (left > 0) return;
      clearInterval(clock);
      reject(new Error(message));
    }, tickMs);
    work.then(resolve, reject).finally(() => clearInterval(clock));
  });
}
