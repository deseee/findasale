/**
 * An answer of the support chat. The assistant writes Markdown: bold, numbered steps, lists, line breaks, links. Drawn with
 * the parser of the guides, so nothing in it is ever treated as HTML and a link can only go to a web page or an email address.
 */
import React from 'react';
import { inline, parseGuide } from './GuideBody';

/** The spellings of a list that the guides don't use: "* a", "• a" and "1) a", also one step in. */
const asGuide = (text: string) =>
  listsTogether(text
    .replace(/^(\s*)[*•]\s+/gm, '$1- ')
    .replace(/^(\s*\d+)\)\s+/gm, '$1. ')
    .replace(/^ {1,3}(?=\d+\. )/gm, '')
    .replace(/^####+ /gm, '### '));

/** "  - a" goes with the list above it, also after an empty line. With no list above it, it starts one. */
function listsTogether(text: string) {
  const lines: string[] = [];
  let inList = false;
  let margin = 0; // of the list, when all of it is indented
  for (const line of text.split('\n')) {
    const indent = /^\s*(?=- )/.exec(line)?.[0].length ?? 0;
    if (indent > 0) {
      if (inList) while (lines[lines.length - 1].trim() === '') lines.pop();
      else margin = indent;
      lines.push(line.slice(Math.min(margin, indent)));
      inList = true;
    } else {
      lines.push(line);
      if (line.trim() !== '') {
        inList = /^(- |\d+\. )/.test(line);
        margin = 0;
      }
    }
  }
  return lines.join('\n');
}

/** ``` on a line of its own opens and closes a block of code: every second part. */
export default function ChatAnswer({ text }: { text: string }) {
  const parts = text.replace(/\r\n?/g, '\n').replace(/```([^`\n]+)```/g, '`$1`').split(/^[ \t]*```[^`\n]*$/m);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return <Prose key={i} text={part} />;
        const code = part.replace(/^\n|\n[ \t]*$/g, '');
        return code && <pre key={i}><code>{code}</code></pre>;
      })}
    </>
  );
}

function Prose({ text }: { text: string }) {
  return (
    <>
      {parseGuide(asGuide(text), '\n').map((block, key) => {
        switch (block.type) {
          case 'ul':
          case 'ol': {
            const List = block.type;
            return (
              <List key={key} {...(block.type === 'ol' ? { start: block.start } : {})}>
                {block.items.map((item, i) => (
                  <li key={i}>
                    {inline(item.text)}
                    {item.below.length > 0 && <ul>{item.below.map((sub, j) => <li key={j}>{inline(sub)}</li>)}</ul>}
                  </li>
                ))}
              </List>
            );
          }
          case 'table':
            return <p key={key}>{[block.head, ...block.rows].map((row, i) => <React.Fragment key={i}>{i > 0 && '\n'}{inline(row.join(', '))}</React.Fragment>)}</p>;
          case 'hr':
            return <hr key={key} />;
          case 'h2':
          case 'h3':
            return <p key={key}><strong>{inline(block.text)}</strong></p>;
          default:
            return <p key={key}>{inline(block.text)}</p>;
        }
      })}
    </>
  );
}
