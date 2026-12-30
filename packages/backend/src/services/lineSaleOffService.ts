/**
 * People standing in the virtual line of a sale that its organizer deletes or cancels: who they are, and telling them.
 * Nobody will call them any more, and the page they were watching is about to go.
 */
import { prisma } from '../lib/prisma';
import { getLineSession, type LineSaleRecord } from '../lib/lineQueue';
import { createNotification } from '../lib/notificationService';
import { sendPushNotification } from '../utils/webpush';

/** The members waiting or called in the line that is open now, first in line first. Never throws: nobody when it can't be read. */
export async function peopleInLine(sale: LineSaleRecord): Promise<string[]> {
  if (sale.status !== 'PUBLISHED') return []; // only a published sale can have a line
  try {
    const organizer = await prisma.organizer.findUnique({ where: { id: sale.organizerId }, select: { timezone: true } });
    const line = await getLineSession(sale, organizer?.timezone);
    if (!line) return [];
    const entries = await prisma.lineEntry.findMany({
      where: { saleId: sale.id, status: { in: ['WAITING', 'NOTIFIED'] } },
      orderBy: { position: 'asc' },
    });
    return line.current(entries).map((entry) => entry.userId);
  } catch (err) {
    console.error(`[lineSaleOff] could not read who is in the line of sale ${sale.id}:`, err);
    return [];
  }
}

/** How many people are told at once: each one takes a few queries and an email, and everybody else needs the database too. */
const PEOPLE_AT_ONCE = 20;

/** In the app, by email and on phones with notifications on, first in line first. Best effort, one failure never stops the others. */
export async function tellPeopleInLine(userIds: string[], sale: { id: string; title: string }, what: 'deleted' | 'cancelled'): Promise<void> {
  const title = 'The sale you are in line for was called off';
  const body = `The organizer ${what} "${sale.title}", so nobody will be called from its line.`;
  const link = `/sales/${sale.id}`;
  const tell = async (userId: string) => {
    await createNotification({ userId, type: 'sale_called_off_line', title, body, link, channel: 'OPERATIONAL', sendEmail: true })
      .catch((err) => console.error(`[lineSaleOff] notification failed for sale ${sale.id}:`, err));
    const phones = await prisma.pushSubscription.findMany({ where: { userId } });
    await Promise.allSettled(phones.map((phone) => sendPushNotification(phone, { title, body, url: link }, { userId, type: 'LINE_QUEUE' })));
  };
  for (let i = 0; i < userIds.length; i += PEOPLE_AT_ONCE) {
    await Promise.allSettled(userIds.slice(i, i + PEOPLE_AT_ONCE).map(tell));
  }
}
