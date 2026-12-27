import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { suppressionService } from '../services/suppressionService';
import { redis } from '../lib/redis';
import { escapeHtml, sanitizeHeaderText } from '../utils/htmlEscape';

const router = Router();

// Contact form validation schema
export const contactFormSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100, 'Name must be 100 characters or less'),
  email: z.string().trim().max(254, 'Email address is too long').email('Invalid email address'),
  subject: z.string().trim().min(1, 'Subject is required').max(150, 'Subject must be 150 characters or less'),
  message: z.string().trim().min(1, 'Message is required').max(5000, 'Message must be 5000 characters or less'),
});

/** One automatic reply per address per day. Counts the reply; no reply when the counter is unavailable. */
const AUTO_REPLY_WINDOW_SECONDS = 24 * 60 * 60;
async function mayAutoReply(email: string): Promise<boolean> {
  try {
    return await redis.setNx(`contact:autoreply:${email.toLowerCase()}`, AUTO_REPLY_WINDOW_SECONDS, '1');
  } catch {
    return false;
  }
}

// Rate limiter for contact form — 5 submissions per 15 minutes
const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5,
  message: { error: 'Too many contact requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// POST /api/contact — public contact form submission
router.post('/', contactLimiter, async (req: Request, res: Response) => {
  try {
    const validatedData = contactFormSchema.parse(req.body);
    const { name, email, subject, message } = validatedData;

    const supportEmail = process.env.SUPPORT_EMAIL || 'support@finda.sale';
    // 2026-10-25: Resend rail, From resolved to the verified finda.sale default (noreply@finda.sale).
    const fromEmail = process.env.RESEND_FROM_EMAIL || 'FindA.Sale <noreply@finda.sale>';

    // Forward to support inbox. Everything the visitor typed is shown as text.
    const forwarded = await transactionalEmailService.emails.send({
      from: fromEmail,
      to: supportEmail,
      replyTo: email,
      subject: `[FindA.Sale Contact] ${sanitizeHeaderText(subject, 150)}`,
      html: `
          <div style="font-family:sans-serif;max-width:600px;margin:0 auto;">
            <h2 style="color:#2563eb;">New Contact Form Submission</h2>
            <table style="width:100%;border-collapse:collapse;">
              <tr><td style="padding:8px;font-weight:bold;width:120px;">Name</td><td style="padding:8px;">${escapeHtml(name)}</td></tr>
              <tr><td style="padding:8px;font-weight:bold;">Email</td><td style="padding:8px;"><a href="mailto:${escapeHtml(encodeURI(email))}">${escapeHtml(email)}</a></td></tr>
              <tr><td style="padding:8px;font-weight:bold;">Subject</td><td style="padding:8px;">${escapeHtml(subject)}</td></tr>
              <tr><td style="padding:8px;font-weight:bold;vertical-align:top;">Message</td><td style="padding:8px;white-space:pre-wrap;">${escapeHtml(message)}</td></tr>
            </table>
          </div>
        `,
      jobName: 'contactFormForward',
      category: 'visitor',
    });
    if (!forwarded.sent && forwarded.reason !== 'not_configured') {
      return res.status(503).json({
        message: `We couldn't send your message just now. Please email ${supportEmail} directly.`,
      });
    }

    // Confirmation to the submitter. It carries none of the submitted text, goes to an address at most once a day,
    // and a problem with it never fails a message that already reached support.
    try {
      if (await suppressionService.isHardSuppressed(email)) {
        console.log(`[contact] Skipping hard-suppressed autoreply recipient: ${email}`);
      } else if (await mayAutoReply(email)) {
        await transactionalEmailService.emails.send({
          from: fromEmail,
          to: email,
          subject: 'We received your message. FindA.Sale',
          html: `
          <div style="font-family:sans-serif;max-width:600px;margin:0 auto;">
            <h2 style="color:#2563eb;">Thanks for reaching out!</h2>
            <p>We've received your message and will get back to you within 1–2 business days.</p>
            <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0;" />
            <p style="color:#9ca3af;font-size:12px;">FindA.Sale: <a href="${process.env.FRONTEND_URL || 'http://localhost:3000'}">finda.sale</a></p>
          </div>
        `,
          jobName: 'contactFormAutoReply',
          category: 'visitor',
        });
      }
    } catch (replyError) {
      console.error('[contact] Automatic reply failed:', replyError instanceof Error ? replyError.message : replyError);
    }

    res.json({ message: 'Message sent successfully.' });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: error.errors });
    }
    console.error('Contact form error:', error);
    res.status(500).json({ message: 'Failed to send message. Please try again.' });
  }
});

export default router;
