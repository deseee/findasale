/**
 * accountWatch/windows.ts: remembers the last ten minutes, or the last day, per subject, in memory and bounded. A restart
 * forgets what was being counted; what was already acted on is in the database. The backend runs one instance; with more, each would judge the requests it saw itself.
 */
import { WINDOW_MS, type Verdict, type WatchEvent } from './rules';

const MAX_SUBJECTS = 4000;
const MAX_EVENTS = 300;

export class WatchWindows {
  private subjects = new Map<string, WatchEvent[]>();

  constructor(private readonly score: (events: WatchEvent[]) => Verdict, private readonly windowMs = WINDOW_MS) {}

  add(subject: string, event: WatchEvent): Verdict {
    const kept = (this.subjects.get(subject) ?? []).filter((e) => event.at - e.at < this.windowMs);
    kept.push(event);
    if (kept.length > MAX_EVENTS) kept.splice(0, kept.length - MAX_EVENTS);
    this.subjects.delete(subject); // re-insert, so the first key is always the one seen longest ago
    this.subjects.set(subject, kept);
    if (this.subjects.size > MAX_SUBJECTS) this.subjects.delete(this.subjects.keys().next().value as string);
    return this.score(kept);
  }

  forget(subject: string): void {
    this.subjects.delete(subject);
  }

  get size(): number {
    return this.subjects.size;
  }
}
