/**
 * Draws the text of a guide (data/guides): headings, lists with one level below them, tables, quotes, rules, and in a line
 * links, bold, italic and `code`. That is all the guides use, so no Markdown package is needed.
 */
import React from 'react';
import Link from 'next/link';
import { safeHref } from '../lib/safeUrl';

interface ListItem { text: string; below: string[] }
type Block =
  | { type: 'h2' | 'h3' | 'quote' | 'p'; text: string }
  | { type: 'ul'; items: ListItem[] }
  | { type: 'ol'; items: ListItem[]; start: number }
  | { type: 'table'; head: string[]; rows: string[][] }
  | { type: 'hr' };

const NUMBER = /^(\d+)\.\s/;
const BELOW = /^\s+- /;
const isTableRow = (line = '') => line.startsWith('|');
const isDivider = (line = '') => /^\|[\s:|-]+\|$/.test(line.trim());
const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
const startsBlock = (line: string, next?: string) =>
  /^(#{1,3} |- |> )/.test(line) || line.trim() === '---' || NUMBER.test(line) || (isTableRow(line) && isDivider(next));

/** `newline` is what a line break inside a paragraph becomes. */
export function parseGuide(body: string, newline = ' '): Block[] {
  const lines = body.split('\n');
  const blocks: Block[] = [];
  let i = 0;
  const list = (marker: RegExp) => {
    const items: ListItem[] = [];
    while (i < lines.length && marker.test(lines[i])) {
      const item: ListItem = { text: lines[i++].replace(marker, ''), below: [] };
      while (i < lines.length && BELOW.test(lines[i])) item.below.push(lines[i++].replace(BELOW, ''));
      items.push(item);
    }
    return items;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') i++;
    else if (/^#{1,3} /.test(line)) {
      // The page has the title as its only h1.
      blocks.push({ type: line.startsWith('### ') ? 'h3' : 'h2', text: line.replace(/^#+ /, '') });
      i++;
    } else if (line.trim() === '---') {
      blocks.push({ type: 'hr' });
      i++;
    } else if (line.startsWith('- ')) blocks.push({ type: 'ul', items: list(/^- /) });
    else if (NUMBER.test(line)) blocks.push({ type: 'ol', start: Number(NUMBER.exec(line)![1]), items: list(NUMBER) });
    else if (line.startsWith('> ')) {
      const quote: string[] = [];
      while (i < lines.length && lines[i].startsWith('> ')) quote.push(lines[i++].slice(2));
      blocks.push({ type: 'quote', text: quote.join(' ') });
    } else if (isTableRow(line) && isDivider(lines[i + 1])) {
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && isTableRow(lines[i]); i++) rows.push(cells(lines[i]));
      blocks.push({ type: 'table', head, rows });
    } else {
      const text: string[] = [];
      do text.push(lines[i++]); while (i < lines.length && lines[i].trim() !== '' && !startsBlock(lines[i], lines[i + 1]));
      blocks.push({ type: 'p', text: text.join(newline) });
    }
  }
  return blocks;
}

const LINK = 'font-medium text-amber-700 dark:text-amber-400 underline underline-offset-2 hover:text-amber-800 dark:hover:text-amber-300';

/** On this site, another site in a new tab, an email address, or only the words if it leads nowhere. */
function GuideLink({ to, children }: { to: string; children: React.ReactNode }) {
  if (/^\/(?![/\\])/.test(to)) return <Link href={to} className={LINK}>{children}</Link>;
  if (/^mailto:[^\s?&@:/]+@[^\s?&@:/]+$/i.test(to)) return <a href={to} className={LINK}>{children}</a>;
  const href = safeHref(to);
  if (!href) return <>{children}</>;
  return <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>{children}</a>;
}

const INLINE = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|\*(\S(?:[^*]*\S)?)\*/g;

export function inline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let from = 0;
  for (const match of Array.from(text.matchAll(INLINE))) {
    const [all, code, label, target, bold, italic] = match;
    if (match.index! > from) out.push(text.slice(from, match.index));
    from = match.index! + all.length;
    const key = match.index;
    if (code) out.push(<code key={key} className="rounded bg-warm-100 dark:bg-warm-900 px-1 py-0.5 text-[0.9em] break-words">{code}</code>);
    else if (label) out.push(<GuideLink key={key} to={target}>{inline(label)}</GuideLink>);
    else if (bold) out.push(<strong key={key}>{inline(bold)}</strong>);
    else out.push(<em key={key}>{inline(italic)}</em>);
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

const items = (list: ListItem[]) =>
  list.map(({ text, below }, i) => (
    <li key={i}>
      {inline(text)}
      {below.length > 0 && (
        <ul className="list-disc list-inside space-y-1 mt-1 pl-6">
          {below.map((sub, j) => <li key={j}>{inline(sub)}</li>)}
        </ul>
      )}
    </li>
  ));

function drawBlock(block: Block, key: number): React.ReactNode {
  const list = 'list-inside space-y-1 text-warm-700 dark:text-warm-300 mb-4';
  switch (block.type) {
    case 'h2':
      return <h2 key={key} className="text-h2 font-heading font-semibold text-warm-900 dark:text-warm-100 mt-8 mb-3">{inline(block.text)}</h2>;
    case 'h3':
      return <h3 key={key} className="text-h3 font-heading font-semibold text-warm-800 dark:text-warm-200 mt-6 mb-2">{inline(block.text)}</h3>;
    case 'ul':
      return <ul key={key} className={`list-disc ${list}`}>{items(block.items)}</ul>;
    case 'ol':
      return <ol key={key} start={block.start} className={`list-decimal ${list}`}>{items(block.items)}</ol>;
    case 'hr':
      return <hr key={key} className="my-6 border-warm-200 dark:border-warm-700" />;
    case 'quote':
      return (
        <blockquote key={key} className="border-l-4 border-warm-300 dark:border-warm-600 pl-4 italic text-warm-700 dark:text-warm-300 mb-4">
          {inline(block.text)}
        </blockquote>
      );
    case 'table':
      return (
        <div key={key} className="overflow-x-auto mb-4">
          <table className="w-full text-left text-body-sm text-warm-700 dark:text-warm-300">
            <thead>
              <tr className="border-b border-warm-300 dark:border-warm-600">
                {block.head.map((cell, i) => <th key={i} scope="col" className="py-2 pr-4 font-semibold text-warm-900 dark:text-warm-100">{inline(cell)}</th>)}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i} className="border-b border-warm-200 dark:border-warm-700">
                  {row.map((cell, j) => <td key={j} className="py-2 pr-4 align-top">{inline(cell)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    default:
      return <p key={key} className="text-body text-warm-700 dark:text-warm-300 leading-relaxed mb-4">{inline(block.text)}</p>;
  }
}

/** `title` is what the page shows above it. A guide that starts with the same line doesn't say it twice. */
export default function GuideBody({ body, title }: { body: string; title: string }) {
  const blocks = parseGuide(body);
  const [first] = blocks;
  const repeats = first?.type === 'h2' && first.text.toLowerCase() === title.toLowerCase();
  return <div className="prose-guide">{(repeats ? blocks.slice(1) : blocks).map(drawBlock)}</div>;
}
