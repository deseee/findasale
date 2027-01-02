import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReactNode } from 'react';
import { faqAnswerText } from '../faqText';

const el = (type: unknown, ...children: unknown[]) => ({ type, props: { children } }) as unknown as ReactNode;

test('keeps inline text, links and numbers in reading order', () => {
  const answer = el(Symbol.for('react.fragment'), 'Click ', el('strong', 'Follow'), ' on ', el({}, 'the sale page'), '. Fee: ', 10, '%.');
  assert.equal(faqAnswerText(answer), 'Click Follow on the sale page. Fee: 10%.');
});

test('separates list items and drops empty nodes', () => {
  const answer = el('div', 'Steps:', el('ul', el('li', 'One'), el('li', 'Two')), false, null);
  assert.equal(faqAnswerText(answer), 'Steps: One Two');
});
