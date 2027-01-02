import api from './api';

/** People still waiting in a sale's line, from GET /lines/:saleId/status. */
export function countWaiting(answer: any): number {
  const entries = Array.isArray(answer) ? answer : answer?.entries;
  if (!Array.isArray(entries)) return 0;
  return entries.filter((entry) => entry?.status === 'WAITING' || entry?.status === 'NOTIFIED').length;
}

/** Zero also when the plan has no line or the server can't say: deleting never waits for this. */
export async function peopleInLine(sale: { id: string; status?: string | null }): Promise<number> {
  if (sale.status !== 'PUBLISHED') return 0; // only a published sale can have a line
  try {
    return countWaiting((await api.get(`/lines/${sale.id}/status`)).data);
  } catch {
    return 0;
  }
}

export function deleteSaleQuestion(title: string, inLine = 0): string {
  const question = `Delete "${title}"? This can't be undone.`;
  if (inLine === 0) return question;
  const people = inLine === 1 ? '1 person is' : `${inLine} people are`;
  return `${people} waiting in line for this sale. If you delete it, their place ends and their page says the sale was called off.\n\n${question}`;
}
