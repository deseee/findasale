/**
 * What the server says is wrong, as text to show. `message` can also be a list of form errors ([{ path, message }]), which a
 * toast would show as "[object Object]". Tested in lib/__tests__/serverMessage.test.ts.
 */
export function serverMessage(err: any, fallback: string): string {
  const message = err?.response?.data?.message;
  const texts = (Array.isArray(message) ? message.map((m) => m?.message ?? m) : [message]).filter((m) => typeof m === 'string' && m);
  return texts.length > 0 ? texts.join('. ') : fallback;
}
