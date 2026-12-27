/**
 * Browser storage that holds answers meant for one signed-in person, and how it is emptied.
 *
 * The service worker does not keep API answers (next.config.js). The one thing the register needs after a page reload
 * with no connection is who is at the register and which sales they can sell for, so the register page keeps exactly
 * that in sessionStorage: this tab only, gone when the tab closes or on logout, and unused after a day.
 */

/** Names under which earlier service workers stored API answers. worker/index.js removes the same ones on update. */
export const API_CACHE_NAMES = ['api-cache'];

export const REGISTER_PATH = '/organizer/pos';
const REGISTER_KEY = 'fas_register_session';
const REGISTER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface RegisterUser {
  id: string;
  name: string;
  role: string;
  roles?: string[];
  organizerTier?: string;
}

export interface RegisterSession {
  savedAt: number;
  user: RegisterUser;
  context: unknown; // the /pos/context answer, read back only by the register page
}

/** Remember who is at the register and its start-up data. Called by the register page once both have loaded. */
export function saveRegisterSession(user: RegisterUser, context: unknown, now: number = Date.now()): void {
  try {
    const { id, name, role, roles, organizerTier } = user;
    const session: RegisterSession = { savedAt: now, user: { id, name, role, roles, organizerTier }, context };
    sessionStorage.setItem(REGISTER_KEY, JSON.stringify(session));
  } catch {
    // Storage blocked or full: the register still works, it just cannot restart without a connection.
  }
}

export function readRegisterSession(now: number = Date.now()): RegisterSession | null {
  try {
    const session = JSON.parse(sessionStorage.getItem(REGISTER_KEY) || 'null') as RegisterSession | null;
    if (!session?.user?.id || typeof session.savedAt !== 'number') return null;
    return now - session.savedAt < REGISTER_MAX_AGE_MS ? session : null;
  } catch {
    return null;
  }
}

/** True when a request never reached the server: no response, or the service worker's own offline answer. */
export function isOfflineFailure(error: unknown): boolean {
  const err = error as { isAxiosError?: boolean; response?: { status?: number; data?: { error?: string } } } | null;
  if (!err) return false;
  if (err.response) return err.response.status === 503 && err.response.data?.error === 'Offline';
  return err.isAxiosError === true;
}

/** Forget everything this browser kept for the signed-in person. Queued offline sales are kept: they still have to sync. */
export async function clearSignedInStorage(): Promise<void> {
  try {
    sessionStorage.removeItem(REGISTER_KEY);
  } catch {
    // storage blocked
  }
  try {
    if (typeof caches !== 'undefined') await Promise.all(API_CACHE_NAMES.map((name) => caches.delete(name)));
  } catch {
    // Cache Storage unavailable in this context
  }
}
