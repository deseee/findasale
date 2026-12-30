/**
 * What the server says is wrong, as text to show. `message` can also be a list of form errors ([{ path, message }]), which a
 * toast would show as "[object Object]". Some routes say it in `error` (which can also be a code like NOT_FOUND, not text), and
 * a rate limit can answer with the text alone. Tested in lib/__tests__/serverMessage.test.ts.
 */
export function serverMessage(err: any, fallback: string): string {
  const { data, status } = err?.response ?? {};
  const message = data?.message;
  const texts = (Array.isArray(message) ? message.map((m) => m?.message ?? m) : [message]).filter((m) => typeof m === 'string' && m);
  if (texts.length > 0) return texts.join('. ');
  const other = typeof data === 'string' && status === 429 ? data : data?.error;
  return typeof other === 'string' && /\s/.test(other) && !/[<>]/.test(other) ? other : fallback;
}
