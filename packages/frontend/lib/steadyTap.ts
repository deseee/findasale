/**
 * Keeps a tap on the question it was meant for. The next waiting question takes the same place on screen at once, so
 * the second half of a double tap would otherwise answer a question nobody has read yet.
 */
export const SETTLE_MS = 600;

export class SteadyTap {
  private subject: string | null = null;
  private since = 0;
  private pressed: string | null = null;

  /** Call on every render with what is being asked about now. */
  show(subject: string | null, now = Date.now()): void {
    if (subject === this.subject) return;
    this.subject = subject;
    this.since = now;
  }

  /** A finger or mouse button went down. */
  press(): void {
    this.pressed = this.subject;
  }

  /** May this tap answer? Not just after the question changed, and not if the press began on another question. */
  accepts(now = Date.now()): boolean {
    const began = this.pressed;
    this.pressed = null;
    if (this.subject === null || (began !== null && began !== this.subject)) return false;
    return now - this.since >= SETTLE_MS;
  }
}
