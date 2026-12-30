/**
 * itemContents: the shopper wording for "pieces in this lot" and a kit's contents on the item page.
 * Pure: no React, no network. The server decides what may be shown (GET /items/:id: lotPieceCount, kitContents).
 * Covered by lib/__tests__/itemContents.test.ts.
 */

export interface KitContents {
  lines: Array<{ title: string; quantity: number }>;
  otherPieceCount: number;
  totalPieces: number;
}

const pieces = (n: number): string => `${n} ${n === 1 ? 'piece' : 'pieces'}`;

/** null when there is nothing to say. `stockTotal` over 1 means several identical lots are stocked. */
export function lotPieceText(count: number | null | undefined, opts: { sold?: boolean; stockTotal?: number | null } = {}): string | null {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 2) return null;
  if ((opts.stockTotal ?? 1) > 1) return `Each lot has ${pieces(count)}, sold together.`;
  if (opts.sold) return `This lot had ${pieces(count)}, sold together.`;
  return `This lot has ${pieces(count)}, sold together.`;
}

export interface KitContentsView {
  heading: string;
  summary: string;
  lines: string[];
  /** Pieces counted but not named, or null. */
  otherLine: string | null;
}

export function kitContentsView(contents: KitContents | null | undefined, opts: { sold?: boolean } = {}): KitContentsView | null {
  if (!contents || contents.totalPieces < 1) return null;
  const { lines, otherPieceCount, totalPieces } = contents;
  return {
    heading: opts.sold ? 'What was in this kit' : "What's in this kit",
    summary: `${pieces(totalPieces)} in total`,
    lines: lines.map((l) => `${l.quantity} x ${l.title}`),
    otherLine:
      otherPieceCount < 1 ? null : lines.length === 0 ? `${pieces(otherPieceCount)}, not listed by name` : `Plus ${otherPieceCount} more ${otherPieceCount === 1 ? 'piece' : 'pieces'} not listed by name`,
  };
}

/** One short line for link previews, or null. */
export function contentsPreviewText(lotPieceCount: number | null | undefined, contents: KitContents | null | undefined): string | null {
  if (contents && contents.totalPieces > 0) return `Kit of ${pieces(contents.totalPieces)}`;
  if (typeof lotPieceCount === 'number' && lotPieceCount >= 2) return `Lot of ${pieces(lotPieceCount)}`;
  return null;
}

/** Plain text appended to the structured-data description. */
export function contentsSchemaText(lotPieceCount: number | null | undefined, contents: KitContents | null | undefined, stockTotal?: number | null): string | null {
  const kit = kitContentsView(contents);
  if (kit) return `${kit.heading}: ${[...kit.lines, ...(kit.otherLine ? [kit.otherLine] : [])].join(', ')}.`;
  return lotPieceText(lotPieceCount, { stockTotal });
}

/** The saved lot number to offer for confirmation, or null (nothing to confirm, or the field holds an unsaved change). */
export function lotCountToConfirm(needsConfirm: boolean | undefined, saved: number | null | undefined, typed: string): number | null {
  if (!needsConfirm || typeof saved !== 'number' || saved < 2) return null;
  return typed.trim() === String(saved) ? saved : null;
}
