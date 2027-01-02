import React, { useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useAuth } from '../components/AuthContext';
import { claimArrivalRedirect, LAST_RETRY_KEY, loginPath, pageToTryAgain } from '../lib/loginArrival';

const AccessDenied = () => {
  const { user, isLoading } = useAuth();
  const router = useRouter();
  const asked = router.query.redirect; // the page they came from (accessDeniedPath)

  // Someone whose sign-in had only just come through belongs on the page after all. Once: a page that refuses them again stays refused.
  useEffect(() => {
    const target = isLoading ? null : pageToTryAgain(user, asked);
    if (target && claimArrivalRedirect(Date.now(), LAST_RETRY_KEY)) router.replace(target);
  }, [user, isLoading, asked]); // eslint-disable-line react-hooks/exhaustive-deps

  // Determine context-appropriate messaging based on user role (L-006)
  const isShopper = user?.role === 'USER';

  let title = 'Access Denied';
  let message = "You don't have permission to access this page.";
  let primaryLink = { href: '/', label: 'Go to Home' };
  let showSecondaryLink = true;

  if (isShopper) {
    title = 'Organizer Area';
    message = 'This area is for organizers only. Shoppers can browse sales and make purchases from their dashboard.';
    primaryLink = { href: '/shopper/dashboard', label: 'Go to Shopper Dashboard' };
  } else if (user) {
    // Any other account, an organizer's too: signing in again would only lead back here
    title = 'Access Denied';
    message = "You don't have permission to view this page.";
  } else {
    // Not logged in
    title = 'Log In Required';
    message = 'This page requires you to be logged in. Please log in or create an account to continue.';
    primaryLink = { href: loginPath(typeof asked === 'string' ? asked : '/'), label: 'Log In' };
    showSecondaryLink = true;
  }

  return (
    <div className="container mx-auto px-4 py-20 flex flex-col items-center justify-center min-h-screen">
        <div className="text-center max-w-md">
          {/* Icon / visual indicator */}
          <div className="mb-6">
            <svg
              className="w-24 h-24 mx-auto text-amber-600"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M12 9v2m0 4v2m0-10a9 9 0 110 18 9 9 0 010-18z"
              />
            </svg>
          </div>

          {/* Heading */}
          <h1 className="text-4xl font-bold text-warm-900 dark:text-warm-100 mb-3">
            {title}
          </h1>

          {/* Description */}
          <p className="text-lg text-warm-600 dark:text-warm-400 mb-8">
            {message}
          </p>

          {/* Action buttons */}
          <div className="flex flex-col gap-3">
            <Link
              href={primaryLink.href}
              className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-semibold py-3 px-6 rounded-lg transition-colors"
            >
              {primaryLink.label}
            </Link>
            {showSecondaryLink && (
              <Link
                href="/contact"
                className="inline-block text-amber-600 hover:text-amber-700 font-semibold py-3 px-6"
              >
                Contact Support
              </Link>
            )}
          </div>
        </div>
      </div>
  );
};

export default AccessDenied;
