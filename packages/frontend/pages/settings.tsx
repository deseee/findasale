/**
 * Settings Redirect Page
 *
 * Routes users to role-appropriate settings:
 * - ORGANIZER → /organizer/settings
 * - USER/SHOPPER → /shopper/settings
 * ?section=notifications (the /settings/notifications link in emails) opens the notification settings there.
 */

import { useEffect } from 'react';
import { useRouter } from 'next/router';
import { useAuth } from '../components/AuthContext';
import { loginPath } from '../lib/loginArrival';
import { settingsTarget } from '../lib/settingsTarget';

const SettingsPage = () => {
  const router = useRouter();
  const { user, isLoading } = useAuth();

  useEffect(() => {
    if (!isLoading && router.isReady) {
      router.replace(user ? settingsTarget(user.roles, router.query.section) : loginPath());
    }
  }, [user, isLoading, router]);

  return (
    <div className="min-h-screen flex items-center justify-center">
      <div className="text-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-amber-600 mx-auto mb-4"></div>
        <p className="text-gray-600 dark:text-gray-400">Redirecting to your settings...</p>
      </div>
    </div>
  );
};

export default SettingsPage;
