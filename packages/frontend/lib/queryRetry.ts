/**
 * Whether a failed read is asked for once more (the default for every react-query read, pages/_app.tsx). Only when a second
 * try can go better: no answer at all, a timeout or a server error. A refusal such as 404 or 403 is the answer.
 */
export function retryOnce(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) return false;
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === undefined || status === 408 || status >= 500;
}
