// Message Notification Email Service
// Sends email notifications when users receive new messages

import { prisma } from '../lib/prisma';
import { buildEmail } from './emailTemplateService';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { suppressionService } from './suppressionService';
import { escapeHtml } from '../utils/htmlEscape';

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://finda.sale';
const FROM_EMAIL = process.env.RESEND_FROM_EMAIL || 'FindA.Sale <noreply@finda.sale>';

interface NewMessageNotification {
  recipientEmail: string;
  recipientName: string;
  senderName: string;
  saleTitle: string | null;
  conversationId: string;
  messagePreview: string;
}

/**
 * Send email notification for new message
 * Non-blocking: wraps send in setImmediate to avoid blocking response
 */
export async function sendNewMessageEmail(notification: NewMessageNotification): Promise<void> {
  try {
    const messageLink = `${FRONTEND_URL}/messages/${notification.conversationId}`;

    const emailHtml = buildEmail({
      preheader: `New message from ${notification.senderName}`,
      headline: `New message from ${notification.senderName}`,
      body: `
<p style="margin: 0 0 16px; color: #374151;">
  You have a new message${notification.saleTitle ? ` about <strong>${escapeHtml(notification.saleTitle)}</strong>` : ''}.
</p>
<p style="margin: 0; padding: 16px; background-color: #f3f4f6; border-left: 4px solid #d97706; border-radius: 4px; color: #374151; line-height: 1.6; font-style: italic;">
  "${escapeHtml(notification.messagePreview)}"
</p>
      `,
      ctaText: 'Read Message',
      ctaUrl: messageLink,
      footerNote: 'Reply directly in the message thread',
    });

    if (await suppressionService.isHardSuppressed(notification.recipientEmail)) {
      console.log(`[messageEmail] Skipping suppressed address: ${notification.recipientEmail}`);
      return;
    }
    const result = await transactionalEmailService.emails.send({
      from: FROM_EMAIL,
      to: notification.recipientEmail,
      subject: `New message from ${notification.senderName}`,
      html: emailHtml,
      // The message is in the app as well, so its mail has a daily budget of its own.
      category: 'notice',
      jobName: 'newMessage',
    });

    console.log(`[messageEmail] ${result?.sent ? 'Sent notification' : `Not sent (${result?.reason ?? 'unknown'})`} to ${notification.recipientEmail}`);
  } catch (err) {
    console.error(`[messageEmail] Failed to send to ${notification.recipientEmail}:`, err);
    throw err;
  }
}

/**
 * Trigger email notification for new message
 * Call this after creating a message in the database
 */
export async function notifyNewMessage(conversationId: string, messageId: string): Promise<void> {
  // Fire-and-forget in background
  setImmediate(async () => {
    try {
      // Fetch message, conversation, and recipient details
      const [message, conversation] = await Promise.all([
        prisma.message.findUnique({
          where: { id: messageId },
          include: { sender: { select: { id: true, name: true } } },
        }),
        prisma.conversation.findUnique({
          where: { id: conversationId },
          include: {
            shopperUser: { select: { id: true, email: true, name: true } },
            organizer: {
              select: {
                userId: true,
                user: { select: { email: true, name: true } },
              },
            },
            sale: { select: { id: true, title: true } },
          },
        }),
      ]);

      if (!message || !conversation) {
        console.log('[messageEmail] Message or conversation not found');
        return;
      }

      // Determine recipient (the one who didn't send the message)
      const isOrganizerSender = message.sender?.id === conversation.organizer.userId;
      const recipientEmail = isOrganizerSender
        ? conversation.shopperUser?.email
        : conversation.organizer.user.email;
      const recipientName = isOrganizerSender
        ? conversation.shopperUser?.name || 'Shopper'
        : conversation.organizer.user.name || 'Organizer';

      if (!recipientEmail) {
        console.log('[messageEmail] No recipient email found');
        return;
      }

      // Trim preview to 150 chars
      const messagePreview = message.body.substring(0, 150) + (message.body.length > 150 ? '...' : '');

      await sendNewMessageEmail({
        recipientEmail,
        recipientName,
        senderName: message.sender?.name || 'A user',
        saleTitle: conversation.sale?.title || null,
        conversationId,
        messagePreview,
      });
    } catch (err) {
      console.error('[messageEmail] Error notifying message:', err);
    }
  });
}
