/**
 * LinkGoogleAccount: the "Link Google Account" control on the settings pages.
 *
 * Google sends the person back to `returnPath` with ?linkGoogle=1. The pending Google profile is then posted to
 * /auth/oauth/link. When the Google address differs from the account's, the backend asks for the current password.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/router';
import { signIn, signOut, useSession } from 'next-auth/react';
import { useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { isLinkingGoogle } from '../lib/linkGoogle';
import { useAuth } from './AuthContext';
import { useToast } from './ToastContext';

interface Props {
  /** The settings page this sits on, with any query it needs, e.g. "/organizer/settings?tab=profile". */
  returnPath: string;
}

const LinkGoogleAccount: React.FC<Props> = ({ returnPath }) => {
  const router = useRouter();
  const { user } = useAuth();
  const { showToast } = useToast();
  const { data: session, status } = useSession();
  const queryClient = useQueryClient();
  const started = useRef(false); // true from the moment a profile is sent until finish()
  const [busy, setBusy] = useState(false);
  const [askPassword, setAskPassword] = useState<string | null>(null);
  const [password, setPassword] = useState('');

  const profile = (session as any)?.oauthProfile;

  // Drop the pending Google profile BEFORE the URL marker, or OAuthBridge would sign in with it.
  const finish = async () => {
    await signOut({ redirect: false }).catch((err) => console.error('[LinkGoogle] signOut failed:', err));
    setAskPassword(null);
    setPassword('');
    started.current = false;
    router.replace(returnPath, undefined, { shallow: true });
  };

  const submit = async (currentPassword?: string) => {
    setBusy(true);
    try {
      await api.post('/auth/oauth/link', {
        provider: profile.provider,
        providerId: profile.providerId,
        email: profile.email,
        oauthAssertion: profile.oauthAssertion,
        ...(currentPassword ? { currentPassword } : {}),
      });
      showToast('Google sign-in is linked to your account.', 'success');
      queryClient.invalidateQueries({ queryKey: ['auth-me-oauth'] });
      await finish();
    } catch (err: any) {
      const code = err.response?.data?.code;
      const message = err.response?.data?.message || 'We could not link your Google account. Please try again.';
      if (code === 'PASSWORD_REQUIRED' || code === 'PASSWORD_INCORRECT') {
        setAskPassword(message);
        setPassword('');
      } else {
        showToast(message, 'error');
        await finish();
      }
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (started.current || !user || status !== 'authenticated' || !profile) return;
    if (!isLinkingGoogle(window.location)) return;
    started.current = true;
    submit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, status, profile]);

  // Leaving the page half way drops the pending Google profile, so it can never be used for anything else.
  useEffect(() => () => {
    if (started.current) signOut({ redirect: false }).catch(() => undefined);
  }, []);

  if (askPassword) {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (password) submit(password);
        }}
        className="w-full space-y-2"
      >
        <p role="alert" className="text-sm text-warm-700 dark:text-gray-300">{askPassword}</p>
        <div className="flex flex-wrap gap-2">
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-label="Current password"
            placeholder="Current password"
            className="flex-1 min-w-[12rem] px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-800 text-warm-900 dark:text-gray-100"
          />
          <button
            type="submit"
            disabled={busy || !password}
            className="px-4 py-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-sm font-medium rounded-lg"
          >
            {busy ? 'Linking...' : 'Link Google'}
          </button>
          <button type="button" onClick={finish} className="px-4 py-2 text-sm font-medium text-warm-700 dark:text-gray-300 hover:underline">
            Cancel
          </button>
        </div>
      </form>
    );
  }

  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => signIn('google', { callbackUrl: `${returnPath}${returnPath.includes('?') ? '&' : '?'}linkGoogle=1` })}
      className="text-sm font-medium text-amber-700 dark:text-amber-400 hover:underline disabled:opacity-50"
    >
      {busy ? 'Linking...' : 'Link Google Account'}
    </button>
  );
};

export default LinkGoogleAccount;
