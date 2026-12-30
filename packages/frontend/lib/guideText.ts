/**
 * What a reader gets to see of a guide in data/guides. The guides also hold the script for the narrator of their video, and
 * link to each other by file name ("review-queue.md"), as they were written.
 * Used by pages/guides/[slug].tsx, drawn by components/GuideBody.tsx. Tested in lib/__tests__/guidePages.test.ts.
 */
const SCRIPT_HEADING = /^## .*\b(video|VO) script\b/i;
const RULE = '---';

/** Without the video script. It goes on to the next heading; the date below it stays. */
function withoutScript(body: string): string {
  let inScript = false;
  const kept: string[] = [];
  for (const line of body.split('\n')) {
    if (line.startsWith('## ')) inScript = SCRIPT_HEADING.test(line);
    if (inScript && !/^\*?Last updated:/.test(line)) continue;
    // Of two rules with nothing left in between, one is enough.
    if (line === RULE && kept.filter((l) => l.trim()).pop() === RULE) continue;
    kept.push(line);
  }
  return kept.join('\n').trim().replace(/\s*\n---$/, '');
}

/** "/guides/x", "x.md" and "x" are all the guide x. Any other link stays as it is. */
export function guideLink(target: string, isGuide: (slug: string) => boolean): string {
  const slug = target.replace(/^\/guides\//, '').replace(/\.md$/, '');
  return isGuide(slug) ? `/guides/${slug}` : target;
}

export const textForReaders = (body: string, isGuide: (slug: string) => boolean): string =>
  withoutScript(body).replace(/\]\(([^)\s]+)\)/g, (_link, target: string) => `](${guideLink(target, isGuide)})`);
