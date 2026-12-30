/**
 * An answer of the support chat. The assistant writes Markdown: bold, numbered steps, lists, line breaks, links. Drawn with
 * the parser of the guides, so nothing in it is ever treated as HTML and a link can only go to a web page or an email address.
 */
import React from 'react';
import { inline, parseGuide } from './GuideBody';

/** The spellings of a list that the guides don't use: "* a", "• a" and "1) a", also one step in. */
const asGuide = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(/^(\s*)[*•]\s+/gm, '$1- ')
    .replace(/^(\s*\d+)\)\s+/gm, '$1. ')
    .replace(/^ {1,3}(?=\d+\. )/gm, '')
    .replace(/^####+ /gm, '### ');

export default function ChatAnswer({ text }: { text: string }) {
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
