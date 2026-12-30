/**
 * Takes over the bounces and complaints that Resend knows about (2026-12-30).
 *
 * Resend's webhook (routes/outreach.ts) is meant to report them, but it had not called once in the week that was checked, and mail
 * written by hand as patrick@ or support@finda.sale goes out through Resend's SMTP server, so its bounces never reach our
 * code or the forwarding mailbox. Resend keeps one suppression list for the whole team, whichever way a mail was sent. Reading it
 * on every bounce run covers both, and catches up after any gap. Adds blocks only, never lifts one.
 *
 * Needs an API key with full access. A key that may only send is refused with 401 restricted_api_key: set RESEND_READ_API_KEY.
 */
import { prisma } from '../lib/prisma';
import { applyProviderEvent } from './recruit/recruitLeadService';

const PAGE = 100;
const MAX_PAGES = 50;
const PAUSE_MS = 600; // Resend allows two calls a second
const TIMEOUT_MS = 15_000;

interface ResendSuppression {
  id: string;
  email: string;
  origin: 'bounce' | 'complaint' | 'manual';
  source_id: string | null;
  created_at: string;
}

export interface ResendSyncResult {
  read: number;
  added: number;
  /** What is in the way, in words for the log. Null after a full read. */
  problem: string | null;
}

async function readPage(key: string, after: string | null): Promise<{ data: ResendSuppression[]; has_more: boolean } | { problem: string }> {
  const query = new URLSearchParams({ limit: String(PAGE), ...(after ? { after } : {}) });
  const res = await fetch(`https://api.resend.com/suppressions?${query}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body: any = await res.json().catch(() => null);
  if (res.status === 401 || res.status === 403) {
    return { problem: `Resend refused to show its suppression list (${res.status} ${body?.name ?? 'no reason given'}). Set RESEND_READ_API_KEY to an API key with full access.` };
  }
  if (!res.ok || !Array.isArray(body?.data)) return { problem: `Resend answered ${res.status} for its suppression list.` };
  return { data: body.data, has_more: body.has_more === true };
}

/** A manual entry is a choice someone made in Resend, not a delivery problem, and is left to Resend. */
async function takeOver(rows: ResendSuppression[]): Promise<number> {
  const wanted = rows.filter((r) => (r.origin === 'bounce' || r.origin === 'complaint') && r.email?.includes('@'));
  if (wanted.length === 0) return 0;
  const known = await prisma.emailSuppression.findMany({
    where: { emailAddress: { in: wanted.map((r) => r.email.toLowerCase()) } },
    select: { emailAddress: true, bounceHard: true, complaintEmail: true },
  });
  const byAddress = new Map(known.map((k) => [k.emailAddress, k]));
  let added = 0;
  for (const row of wanted) {
    const emailAddress = row.email.toLowerCase();
    const complaint = row.origin === 'complaint';
    const existing = byAddress.get(emailAddress);
    if (complaint ? existing?.complaintEmail : existing?.bounceHard) continue;
    const parsed = new Date(row.created_at);
    const at = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
    const block = {
      ...(complaint ? { complaintEmail: at, bounceCategory: 'COMPLAINT' } : { bounceHard: true }),
      suppressionReason: complaint ? 'complaint' : 'hard_bounce',
      ...(row.source_id ? { resendEventId: row.source_id, resendTimestamp: at } : {}),
      classifiedAt: new Date(),
    };
    await prisma.emailSuppression.upsert({
      where: { emailAddress },
      update: block,
      // Dated when it happened: the weekly bounce rate counts rows by createdAt, and a first full read is not a bad week.
      create: { emailAddress, createdAt: at, suppressedAt: at, ...block },
    });
    await applyProviderEvent(row.source_id ?? undefined, complaint ? 'email.complained' : 'email.suppressed');
    added++;
  }
  return added;
}

export async function syncResendSuppressions(): Promise<ResendSyncResult> {
  const result: ResendSyncResult = { read: 0, added: 0, problem: null };
  const key = process.env.RESEND_READ_API_KEY || process.env.RESEND_API_KEY;
  if (!key) return { ...result, problem: 'RESEND_API_KEY is not set.' };
  try {
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (page > 0) await new Promise((r) => setTimeout(r, PAUSE_MS));
      const answer = await readPage(key, after);
      if ('problem' in answer) return { ...result, problem: answer.problem };
      result.read += answer.data.length;
      result.added += await takeOver(answer.data);
      if (!answer.has_more || answer.data.length === 0) return result;
      after = answer.data[answer.data.length - 1].id;
    }
    result.problem = `Stopped after ${MAX_PAGES * PAGE} entries.`;
  } catch (err) {
    result.problem = err instanceof Error ? err.message : String(err);
  }
  return result;
}
