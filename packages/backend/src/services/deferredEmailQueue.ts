/**
 * Mail saved for a later run that belongs to a deleted account goes with it. Call in the transaction that deletes the user
 * (`db` is `any` because the client of an extended prisma.$transaction is not a plain Prisma.TransactionClient).
 */
export async function deleteQueuedEmails(email: string, db: any): Promise<void> {
  if (!email) return;
  await db.deferredEmail.deleteMany({ where: { toEmail: { equals: email, mode: 'insensitive' } } });
}
