import { Request, Response } from 'express';
import { shownXp } from '../lib/explorerRank';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { stripSensitiveUserFields } from '../utils/authSecurity';
import { sanitizeHeaderText } from '../utils/htmlEscape';
import { issueRefreshToken } from '../services/refreshTokenService';
import { referralTrancheService } from '../services/referralTrancheService';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import type { Organizer } from '@prisma/client';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import {
  generateAndStoreChallenge,
  getAndValidateChallenge,
  clearChallenge,
} from '../lib/webauthnChallenges';
import { huntPassFields } from '../lib/huntPass';

const WEBAUTHN_RP_ID = process.env.WEBAUTHN_RP_ID || 'localhost';
const WEBAUTHN_ORIGIN = process.env.WEBAUTHN_ORIGIN || 'http://localhost:3000';
const WEBAUTHN_RP_NAME = 'FindA.Sale';

// 2026-12-27: a new way to sign in can only be added to an account whose email address is confirmed.
const VERIFY_EMAIL_FIRST = {
  code: 'EMAIL_NOT_VERIFIED',
  message: 'Please verify your email address before adding a passkey.',
};

/** The label the person typed for the device. It is shown in the account and quoted in the notice email. */
const cleanDeviceName = (raw: unknown): string =>
  (typeof raw === 'string' ? sanitizeHeaderText(raw.replace(/[<>]/g, ''), 60) : '') || 'Passkey';

/**
 * POST /api/auth/passkey/register/begin
 * Start passkey registration for authenticated user
 */
export const registerBegin = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Not authenticated' });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    if (user.emailVerified !== true) return res.status(403).json(VERIFY_EMAIL_FIRST);

    const options = await generateRegistrationOptions({
      rpID: WEBAUTHN_RP_ID,
      rpName: WEBAUTHN_RP_NAME,
      userID: Buffer.from(userId), // v10+ requires Uint8Array, not string
      userName: user.email,
      userDisplayName: user.name || 'User',
      // Support both platform (biometric) and cross-platform (security key)
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'discouraged',
        userVerification: 'preferred',
      },
      timeout: 60000,
    });

    // Override simplewebauthn's generated challenge with our own stored challenge
    // so registerComplete can retrieve it by userId for expectedChallenge verification.
    // generateRegistrationOptions generates its own internal challenge — we discard it
    // and replace with ours so the two sides stay in sync.
    const challenge = generateAndStoreChallenge(userId, 'registration');
    const optionsWithChallenge = {
      ...options,
      challenge: challenge,
    };

    res.json({ publicKeyOptions: optionsWithChallenge });
  } catch (error) {
    console.error('Passkey registration begin error:', error);
    res.status(500).json({ message: 'Server error during registration setup' });
  }
};

/**
 * POST /api/auth/passkey/register/complete
 * Complete passkey registration for authenticated user
 */
export const registerComplete = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Not authenticated' });
    }

    const {
      id: credentialIdBase64,
      rawId: rawIdBase64,
      response: clientResponse,
      type,
      deviceName,
    } = req.body;

    if (!credentialIdBase64 || !clientResponse) {
      return res.status(400).json({ message: 'Missing credential data' });
    }

    const account = await prisma.user.findUnique({ where: { id: userId }, select: { emailVerified: true } });
    if (account?.emailVerified !== true) return res.status(403).json(VERIFY_EMAIL_FIRST);

    // Retrieve and validate challenge (one-time use)
    const challenge = await getAndValidateChallenge(userId, 'registration');
    if (!challenge) {
      return res
        .status(400)
        .json({
          message:
            'Challenge expired or invalid. Please start registration again.',
        });
    }

    try {
      // Verify the registration response — v10 expects the full RegistrationResponseJSON,
      // not just the inner .response sub-object
      const verified = await verifyRegistrationResponse({
        response: {
          id: credentialIdBase64,
          rawId: rawIdBase64,
          response: clientResponse,
          type,
          clientExtensionResults: {},
        },
        expectedChallenge: challenge,
        expectedOrigin: WEBAUTHN_ORIGIN,
        expectedRPID: WEBAUTHN_RP_ID,
      });

      if (!verified.verified) {
        await clearChallenge(userId);
        return res
          .status(400)
          .json({ message: 'Registration verification failed' });
      }

      // Extract credential data — v10.0.1 keeps these directly on registrationInfo
      const regCredentialID = verified.registrationInfo?.credentialID;
      const regCredentialPublicKey = verified.registrationInfo?.credentialPublicKey;
      const regCounter = verified.registrationInfo?.counter ?? 0;

      if (!regCredentialID || !regCredentialPublicKey) {
        return res.status(400).json({ message: 'Invalid credential data' });
      }

      // credentialID is a Base64URLString
      const credentialIdBase64url = regCredentialID;

      // Store public key as base64url (publicKey is Uint8Array)
      const publicKeyBase64url = Buffer.from(regCredentialPublicKey).toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');

      // Check if credential already exists
      const existingCredential = await prisma.passkeyCredential.findUnique({
        where: { credentialId: credentialIdBase64url },
      });

      if (existingCredential) {
        return res.status(409).json({ message: 'This passkey is already registered' });
      }

      // Store passkey credential in database
      const newCredential = await prisma.passkeyCredential.create({
        data: {
          userId,
          credentialId: credentialIdBase64url,
          publicKey: publicKeyBase64url,
          counter: regCounter,
          deviceName: cleanDeviceName(deviceName),
        },
      });

      // Security notification: a new passkey grants full account access, so this is a
      // classic account-takeover vector (attacker adds their own passkey after phishing
      // a session). Alert the account owner immediately, in case this wasn't them.
      // (ADD, S1192 security-notification audit). sendEmail: true.
      createNotification({
        userId,
        type: 'passkey_added',
        title: 'A new passkey was added to your account',
        body: `A new passkey ("${newCredential.deviceName || 'Passkey'}") was just registered on your FindA.Sale account. If this was not you, remove it immediately from your account security settings and contact support.`,
        channel: 'OPERATIONAL',
        sendEmail: true,
      }).catch((err) => {
        console.error('[SecurityNotification] Failed to send passkey_added notification:', err);
      });

      res.status(201).json({
        id: newCredential.id,
        credentialId: newCredential.credentialId,
        deviceName: newCredential.deviceName,
        createdAt: newCredential.createdAt,
        message: 'Passkey registered successfully',
      });
    } catch (verifyError) {
      console.error('Passkey verification error:', verifyError);
      return res.status(400).json({ message: 'Invalid credential response' });
    }
  } catch (error) {
    console.error('Passkey registration complete error:', error);
    res.status(500).json({ message: 'Server error during registration completion' });
  }
};

/**
 * POST /api/auth/passkey/authenticate/begin
 * Start passkey authentication (public endpoint)
 */
export const authenticateBegin = async (req: Request, res: Response) => {
  try {
    // Generate unique challengeId per request to support concurrent auth flows
    const challengeId = randomUUID();
    const challenge = generateAndStoreChallenge(challengeId, 'auth');

    // For now, we don't know which user is logging in, so allowCredentials is empty
    // The browser will use the resident key (discoverable credential) flow
    const options = await generateAuthenticationOptions({
      rpID: WEBAUTHN_RP_ID,
      timeout: 60000,
      userVerification: 'preferred',
    });

    // Override challenge with our stored one
    const optionsWithChallenge = {
      ...options,
      challenge: challenge,
    };

    res.json({ publicKeyOptions: optionsWithChallenge, challengeId });
  } catch (error) {
    console.error('Passkey authentication begin error:', error);
    res.status(500).json({ message: 'Server error during authentication setup' });
  }
};

/**
 * DELETE /api/auth/passkey/:credentialId
 * Delete a passkey credential (requires authentication)
 */
export const deletePasskey = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Not authenticated' });
    }

    const { credentialId } = req.params;

    // Verify the credential belongs to the authenticated user
    const credential = await prisma.passkeyCredential.findUnique({
      where: { credentialId },
    });

    if (!credential || credential.userId !== userId) {
      return res.status(404).json({ message: 'Passkey not found' });
    }

    // Delete the credential
    await prisma.passkeyCredential.delete({
      where: { credentialId },
    });

    // Security notification: an attacker removing a legitimate passkey (e.g. to lock the
    // real owner out before adding their own) is also account-takeover-relevant. Alert
    // the account owner. (ADD, S1192 security-notification audit). sendEmail: true.
    createNotification({
      userId,
      type: 'passkey_removed',
      title: 'A passkey was removed from your account',
      body: `A passkey ("${credential.deviceName || 'Passkey'}") was just removed from your FindA.Sale account. If this was not you, contact support immediately.`,
      channel: 'OPERATIONAL',
      sendEmail: true,
    }).catch((err) => {
      console.error('[SecurityNotification] Failed to send passkey_removed notification:', err);
    });

    res.json({ message: 'Passkey deleted successfully' });
  } catch (error) {
    console.error('Passkey deletion error:', error);
    res.status(500).json({ message: 'Server error during passkey deletion' });
  }
};

/**
 * GET /api/auth/passkey/list
 * List all passkeys for authenticated user
 */
export const listPasskeys = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Not authenticated' });
    }

    const credentials = await prisma.passkeyCredential.findMany({
      where: { userId },
      select: {
        id: true,
        credentialId: true,
        deviceName: true,
        createdAt: true,
        counter: true,
      },
    });

    res.json({ credentials });
  } catch (error) {
    console.error('Passkey list error:', error);
    res.status(500).json({ message: 'Server error retrieving passkeys' });
  }
};

/**
 * POST /api/auth/passkey/authenticate/complete
 * Complete passkey authentication (public endpoint)
 * Returns JWT on success
 */
export const authenticateComplete = async (req: Request, res: Response) => {
  try {
    const { id: credentialIdBase64, rawId: rawIdBase64, response: clientResponse, type, challengeId } = req.body;

    if (!credentialIdBase64 || !clientResponse || !challengeId) {
      return res.status(400).json({ message: 'Missing credential data' });
    }

    // Convert base64 credentialId to base64url for lookup
    const credentialIdBase64url = credentialIdBase64
      .toString()
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');

    // Find the passkey credential
    const credential = await prisma.passkeyCredential.findUnique({
      where: { credentialId: credentialIdBase64url },
      include: { user: true },
    });

    if (!credential) {
      return res.status(401).json({ message: 'Authentication failed' });
    }

    const user = credential.user;

    // Retrieve challenge from storage using the challengeId from client (one-time use)
    const challenge = await getAndValidateChallenge(challengeId, 'auth');

    if (!challenge) {
      return res.status(400).json({ message: 'Challenge not found or expired. Start authentication again.' });
    }

    try {
      // Convert stored public key from base64url back to Buffer
      const publicKeyBuffer = Buffer.from(
        credential.publicKey
          .replace(/-/g, '+')
          .replace(/_/g, '/'),
        'base64'
      );

      // Verify authentication response (pre-v11 API: uses authenticator object)
      // FIX 2026-09-05 (P0, live-QA'd): verifyAuthenticationResponse() expects the FULL
      // AuthenticationResponseJSON shape as `response` (id/rawId/type as siblings of the
      // inner assertion object) -- passing only the bare clientResponse threw
      // "Error: Missing credential ID" on every login attempt, for every user, on every
      // device, since this feature shipped. Mirrors the already-working reconstruction
      // in registerComplete() above exactly.
      const verified = await verifyAuthenticationResponse({
        response: {
          id: credentialIdBase64,
          rawId: rawIdBase64,
          response: clientResponse,
          type,
          clientExtensionResults: {},
        },
        expectedChallenge: challenge,
        expectedOrigin: WEBAUTHN_ORIGIN,
        expectedRPID: WEBAUTHN_RP_ID,
        authenticator: {
          credentialID: credentialIdBase64url,
          credentialPublicKey: publicKeyBuffer,
          counter: credential.counter,
        },
      });

      if (!verified.verified) {
        return res.status(401).json({ message: 'Authentication verification failed' });
      }

      // Atomically update counter to prevent replay attacks
      // Only update if the new counter is higher than the stored counter (prevents race condition)
      const newCounter = verified.authenticationInfo?.newCounter || credential.counter;
      const updated = await prisma.passkeyCredential.updateMany({
        where: {
          id: credential.id,
          counter: { lt: newCounter }, // Only update if current counter is less than new counter
        },
        data: {
          counter: newCounter,
        },
      });

      // If no rows were updated, it indicates a replay attack or concurrent auth with same counter
      if (updated.count === 0) {
        return res.status(401).json({ message: 'Authentication replay detected' });
      }

      // 2026-09-30: password and OAuth login already refuse suspended / soft-deleted accounts; the passkey path never did.
      if (user.deletedAt || user.suspendedAt) {
        return res.status(403).json({ message: 'This account is not available. Contact support@finda.sale.' });
      }

      // Load organizer if user is an organizer (for subscriptionTier and other fields in JWT)
      // S1178 BQ fix: user.role (scalar, deprecated) can drift out of sync with the
      // canonical user.roles[] array -- a user whose organizer privilege lives only in
      // roles[] was silently skipped here, shipping a JWT with subscriptionTier defaulted
      // to 'SIMPLE' and organizerTokenVersion/onboardingComplete defaulted to 0/false,
      // same class of bug as the S1177 tier-resolution fix. Same hasOrganizerRole check
      // already used across saleController.ts.
      let organizerProfile: Organizer | null = null;
      let subscriptionLapsed = false;
      const hasOrganizerRole = user.roles?.includes('ORGANIZER') || user.role === 'ORGANIZER';
      if (hasOrganizerRole) {
        organizerProfile = await prisma.organizer.findUnique({
          where: { userId: user.id },
        });

        // Feature #75: Check subscription lapse status from roleSubscriptions.
        // S1197: passkey login previously never computed this at all (see claims fix below).
        const roleSubscription = await prisma.userRoleSubscription.findFirst({
          where: {
            userId: user.id,
            role: 'ORGANIZER',
          },
        });

        if (roleSubscription) {
          subscriptionLapsed = roleSubscription.tierLapsedAt !== null && roleSubscription.tierResumedAt === null;
        }
      }

      // S1197: JWT issuance brought in line with authController.ts login()/register()/
      // oauthLogin()/redeemInvite() — was a hand-rolled duplicate missing roles[],
      // subscriptionStatus, subscriptionLapsed, emailVerified, createdAt, and issuing a
      // single 7-day token with no refresh pair. Now issues the same short-lived access
      // token + httpOnly refresh-token-cookie pair as every other login path, so a
      // passkey session behaves identically to a password session (silent refresh,
      // tier-change propagation via /auth/refresh) instead of drifting out of sync.
      const jwtSecret = process.env.JWT_SECRET;
      if (!jwtSecret) throw new Error('JWT_SECRET is not set');

      const userRoles = (user.roles && user.roles.length > 0) ? user.roles : [user.role];
      const token = jwt.sign(
        {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          roles: userRoles,
          referralCode: user.referralCode,
          tokenVersion: user.tokenVersion,
          emailVerified: user.emailVerified,
          subscriptionTier: organizerProfile?.subscriptionTier ?? 'SIMPLE',
          subscriptionStatus: organizerProfile?.subscriptionStatus ?? null,
          subscriptionLapsed: subscriptionLapsed,
          organizerTokenVersion: organizerProfile?.tokenVersion ?? 0,
          onboardingComplete: organizerProfile?.onboardingComplete ?? false,
          createdAt: user.createdAt.toISOString(),
          huntPassActive: user.huntPassActive,
          huntPassExpiry: user.huntPassExpiry,
          ...huntPassFields(user),
          guildXp: shownXp(user.guildXp), // Phase 2a: Explorer's Guild XP
        },
        jwtSecret,
        { expiresIn: '1h' } // matches authController.ts login() — was '7d'
      );

      // P0 Security Fix pattern (matches authController.ts login()): short-lived access
      // token + long-lived refresh token, refresh token carries only version claims.
      // 2026-09-30: rotation family row + jti (services/refreshTokenService.ts)
      const refreshToken = await issueRefreshToken(
        {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          roles: userRoles,
          tokenVersion: user.tokenVersion,
          organizerTokenVersion: organizerProfile?.tokenVersion ?? 0,
        },
        { req }
      );

      res.cookie('accessToken', token, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 1000, // 1 hour — must match access token expiresIn above
      });

      res.cookie('refreshToken', refreshToken, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days — must match refresh token expiresIn above
      });

      // Same trimmed user row as every other sign-in answer; includes role for the frontend redirect logic
      res.json({
        message: 'Authentication successful',
        token,
        user: stripSensitiveUserFields(user),
      });

      // An invited friend who signs in with a passkey has a login day too. recordLogin never throws.
      await referralTrancheService.recordLogin(user.id);
    } catch (verifyError) {
      console.error('Passkey verification error:', verifyError);
      return res.status(400).json({ message: 'Invalid credential response' });
    }
  } catch (error) {
    console.error('Passkey authentication complete error:', error);
    res.status(500).json({ message: 'Server error during authentication completion' });
  }
};
