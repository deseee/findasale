/**
 * The server's own message when POST /auth/resend-verification refuses because mail to that address cannot be
 * delivered (422 EMAIL_UNDELIVERABLE), otherwise null. Trying again later does not help these people: they need to
 * use a different address, so show this in place of "try again in a few minutes".
 */
export function undeliverableEmailMessage(error: unknown): string | null {
  const data = (error as { response?: { data?: { code?: unknown; message?: unknown } } } | null)?.response?.data;
  if (data?.code !== 'EMAIL_UNDELIVERABLE') return null;
  return typeof data.message === 'string' && data.message
    ? data.message
    : "We can't deliver email to this address. Use a different email or contact support@finda.sale.";
}
