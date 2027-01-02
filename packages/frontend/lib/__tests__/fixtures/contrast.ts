/** Contrast (WCAG) of the colours that Tailwind classes give, for tests of pages that can't be seen here. */
const resolveConfig = require('tailwindcss/resolveConfig');
export const { colors } = resolveConfig(require('../../../tailwind.config.js')).theme;

export type Rgb = number[];
export const rgb = (hex: string): Rgb => (hex.length === 4 ? hex.replace(/[^#]/g, '$&$&') : hex).match(/[^#]{2}/g)!.map((v) => parseInt(v, 16));
export const over = (top: Rgb, alpha: number, under: Rgb): Rgb => top.map((v, i) => v * alpha + under[i] * (1 - alpha));
const luminance = (c: Rgb) => c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
export const contrast = (a: Rgb, b: Rgb) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

/** The colour that these classes give: "text-amber-700", "bg-white", "dark:bg-amber-900/20" on top of `under`. Null without one. */
export function colourOf(names: string[], kind: 'text' | 'bg', dark: boolean, under: Rgb): Rgb | null {
  const find = (prefix: string) => names.map((n) => new RegExp(`^${prefix}${kind}-(?:(white|black)|([a-z]+)-(\\d+))(?:/(\\d+))?$`).exec(n)).find(Boolean);
  const found = (dark && find('dark:')) || find('');
  if (!found) return null;
  const [, plain, name, shade, alpha] = found;
  return over(rgb(plain ? colors[plain] : colors[name][shade]), alpha ? Number(alpha) / 100 : 1, under);
}
export const colour = (...of: Parameters<typeof colourOf>): Rgb => colourOf(...of)!;

/** Contrast of the text right in `el` as it is seen, on a page of this colour: with the grounds and the opacity of all around it. */
export function seenContrast(el: any, dark: boolean, page: Rgb): number {
  const around: string[][] = [];
  for (let e = el; e; e = e.parentElement) around.unshift((e.getAttribute('class') ?? '').split(/\s+/));
  const see = (i: number, under: Rgb, ink: Rgb): [Rgb, Rgb] => {
    if (i === around.length) return [ink, under];
    const names = around[i];
    const ground = colourOf(names, 'bg', dark, under) ?? under;
    const faded = names.map((n) => /^opacity-(\d+)$/.exec(n)).find(Boolean);
    const seen = see(i + 1, ground, colourOf(names, 'text', dark, ground) ?? ink);
    return faded ? (seen.map((c) => over(c, Number(faded[1]) / 100, under)) as [Rgb, Rgb]) : seen;
  };
  return contrast(...see(0, page, dark ? [255, 255, 255] : [0, 0, 0]));
}
