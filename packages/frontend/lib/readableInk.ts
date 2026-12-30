/** Text colors for an organizer's brand color, which can be anything from black to pale yellow (WCAG AA, 4.5:1). */
const DARK = '#1f2937';
const AA = 4.5;

function luminance(hex: string): number | null {
  const short = /^#?([\da-f])([\da-f])([\da-f])$/i.exec(hex.trim());
  const full = short ? short.slice(1).map((digit) => digit + digit).join('') : /^#?([\da-f]{6})$/i.exec(hex.trim())?.[1];
  if (!full) return null;
  const [r, g, b] = [0, 2, 4].map((at) => {
    const part = parseInt(full.slice(at, at + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Contrast of two hex colors, 1 to 21. Null when one of them is not a hex color. */
export function contrast(a: string, b: string): number | null {
  const [one, two] = [luminance(a), luminance(b)];
  if (one === null || two === null) return null;
  return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
}

/** The brand color for text on white paper, or a dark gray when it would be too faint there. */
export const brandInkOnPaper = (brand: string): string => ((contrast(brand, '#ffffff') ?? 0) >= AA ? brand : DARK);

/** White on the brand color where that can be read, else dark gray. */
export const inkOnBrand = (brand: string): string => ((contrast(brand, '#ffffff') ?? AA) >= AA ? '#ffffff' : DARK);
