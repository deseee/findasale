import type { ReactNode } from 'react';

// Plain text of a rendered FAQ answer, so the FAQPage structured data always says what the page says.
// Reads element children only: an answer must not use a component that renders its own text from other props.
const BLOCK_TAGS = new Set(['p', 'div', 'ul', 'ol', 'li', 'br']);

function collect(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collect).join('');
  const element = node as unknown as { type?: unknown; props?: { children?: ReactNode } };
  const text = collect(element.props?.children);
  return typeof element.type === 'string' && BLOCK_TAGS.has(element.type) ? ` ${text} ` : text;
}

export function faqAnswerText(answer: ReactNode): string {
  return collect(answer).replace(/\s+/g, ' ').trim();
}
