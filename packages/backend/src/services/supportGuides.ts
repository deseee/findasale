/**
 * The guides that bear on a question, for the support chat (controllers/supportController.ts). All of them together are about
 * 100,000 tokens, so only the few that match are sent.
 */
import { SUPPORT_GUIDES } from './supportGuidesData';

const MAX_GUIDES = 3;
const MAX_CHARS_EACH = 5000;
const ENOUGH = 5; // a word of the title, or several words of the text

const COMMON = new Set(
  ('a about after all also am an and any are as at be been before but by can could did do does for from get got had has have how i if in into is it ' +
    'its me my no not of on once one or our out should so than that the their them then there they this to too up us use using was way we what ' +
    'when where which who why will with would you your want need find make sale sales item items findasale').split(' ')
);

/** The words that say what a text is about, without plural endings. */
const words = (text: string): string[] =>
  (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((w) => (w.length > 3 ? w.replace(/s$/, '') : w)).filter((w) => w.length > 1 && !COMMON.has(w));

const INDEX = SUPPORT_GUIDES.map((guide) => {
  const counts = new Map<string, number>();
  for (const word of words(guide.text)) counts.set(word, (counts.get(word) ?? 0) + 1);
  return { guide, title: new Set(words(`${guide.title} ${guide.slug}`)), counts };
});

/** Words people use for something a guide calls by another name. */
const ALSO: Record<string, string> = { register: 'pos', checkout: 'pos', cashier: 'pos', cost: 'plan', fee: 'plan', return: 'refund', poster: 'flyer' };

export function guidesFor(question: string): Array<{ slug: string; title: string; text: string }> {
  const said = words(question);
  const asked = [...new Set([...said, ...said.map((w) => ALSO[w]).filter(Boolean)])];
  // In the text, a word most guides use says little about which one is meant. In a title it still does.
  const weight = new Map(asked.map((w) => [w, INDEX.filter((g) => g.counts.has(w)).length > INDEX.length / 2 ? 0 : 1]));
  return INDEX.map(({ guide, title, counts }) => ({
    guide,
    score: asked.reduce((sum, w) => sum + (title.has(w) ? 5 : 0) + (weight.get(w) ?? 0) * Math.min(counts.get(w) ?? 0, 3), 0),
  }))
    .filter((g) => g.score >= ENOUGH)
    .sort((a, b) => b.score - a.score || a.guide.slug.localeCompare(b.guide.slug))
    .slice(0, MAX_GUIDES)
    .map(({ guide }) => ({ ...guide, text: guide.text.slice(0, MAX_CHARS_EACH) }));
}

/** The matching guides as the chat is shown them, or '' when none matches. */
export function guideSection(question: string): string {
  const found = guidesFor(question);
  if (found.length === 0) return '';
  return `Guides from the site that may answer this question. Use what they say, and link one as https://finda.sale/guides/<name> when it helps. Where a guide and the facts above disagree, the facts are right.

${found.map((g) => `<guide name="${g.slug}" title="${g.title}">\n${g.text}\n</guide>`).join('\n\n')}`;
}
