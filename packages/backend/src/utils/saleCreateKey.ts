/**
 * Making a sale twice with the same key gives the same draft. create-sale sends a key per form (createKey in
 * packages/frontend/lib/saleDraft.ts), so trying again after the answer got lost doesn't leave a second draft.
 *
 * The key is not stored: the id of the sale is made from it. The id is the primary key, so two tries at the same moment can't
 * both make one either. The organizer is part of it, so nobody gets to the sale of someone else with a key.
 *
 * Only a draft is handed out again. When the sale of a key was published or deleted, the next one of that key is made or found,
 * because create-sale never saves over a sale that is no longer a draft.
 */
import { createHash } from 'crypto';
import type { Sale } from '@prisma/client';
import { prisma } from '../lib/prisma';

const MOST_SALES_PER_KEY = 50;

/** The key of a request, or null without a usable one (an older page sends none). The same form as in refundController.ts. */
export const createKeyOf = (body: { idempotencyKey?: unknown } | undefined): string | null =>
  typeof body?.idempotencyKey === 'string' && /^[A-Za-z0-9_:-]{8,64}$/.test(body.idempotencyKey) ? body.idempotencyKey : null;

/** Looks like any other sale id: "c" and 24 lowercase letters and digits (frontend lib/seo/salePage.ts checks that). */
export function saleIdOfKey(organizerId: string, key: string, nth: number): string {
  const hash = createHash('sha256').update(JSON.stringify([organizerId, key, nth])).digest('hex');
  return `c${BigInt(`0x${hash}`).toString(36).padStart(24, '0').slice(-24)}`;
}

/** The draft an earlier try made, or else the id for the new sale. Neither when there is no key: any id will do then. */
export async function draftOfCreateKey(organizerId: string, key: string | null): Promise<{ draft?: Sale; id?: string }> {
  for (let nth = 0; key && nth < MOST_SALES_PER_KEY; nth++) {
    const id = saleIdOfKey(organizerId, key, nth);
    const sale = await prisma.sale.findUnique({ where: { id } });
    if (!sale) return { id };
    if (sale.organizerId === organizerId && sale.status === 'DRAFT' && !sale.deletedAt) return { draft: sale };
  }
  return {};
}
