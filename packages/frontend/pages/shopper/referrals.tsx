import Head from 'next/head';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { useAuth } from '../../components/AuthContext';
import { useReferral } from '../../hooks/useReferral';
import { loginPath } from '../../lib/loginArrival';
import { REFERRAL_PURCHASE_TEXT, REFERRAL_SIGNUP_TEXT, REFERRAL_XP, referralNumbers } from '../../lib/referralInfo';

export default function ReferralsPage() {
  const router = useRouter();
  const { user, isLoading: authLoading } = useAuth();
  const { data, isLoading } = useReferral();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!authLoading && !user) {
      router.push(loginPath());
    }
  }, [user, authLoading, router]);

  if (authLoading || !user) {
    return null;
  }

  const handleCopyLink = async () => {
    if (data?.referralLink) {
      try {
        await navigator.clipboard.writeText(data.referralLink);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch (err) {
        console.error('Failed to copy:', err);
      }
    }
  };

  const handleShare = (platform: string) => {
    const link = data?.referralLink || '';
    const message = encodeURIComponent('Join me on FindA.Sale to discover great deals at garage sales, yard sales, auctions, flea markets, and more!');

    let shareUrl = '';
    switch (platform) {
      case 'whatsapp':
        shareUrl = `https://wa.me/?text=${message} ${encodeURIComponent(link)}`;
        break;
      case 'sms':
        shareUrl = `sms:?body=${message} ${encodeURIComponent(link)}`;
        break;
      case 'email':
        shareUrl = `mailto:?subject=Join me on FindA.Sale&body=${message}%0A%0A${encodeURIComponent(link)}`;
        break;
      case 'twitter':
        shareUrl = `https://twitter.com/intent/tweet?text=${message}&url=${encodeURIComponent(link)}`;
        break;
      default:
        return;
    }

    window.open(shareUrl, '_blank');
  };

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white dark:bg-gray-900">
        <p className="text-gray-600 dark:text-gray-300">Loading your referral info...</p>
      </div>
    );
  }

  const { joined, bonusesPaid, waiting } = referralNumbers(data);

  return (
    <>
      <Head>
        <title>Share & Earn - FindA.Sale</title>
        <meta name="description" content="Earn XP by referring friends to FindA.Sale" />
      </Head>

      <div className="min-h-screen bg-gradient-to-b from-blue-50 to-white dark:from-gray-800 dark:to-gray-900">
        <div className="max-w-4xl mx-auto px-4 py-8">
          {/* Hero Section */}
          <div className="text-center mb-12">
            <div className="text-6xl mb-4">🎁</div>
            <h1 className="text-4xl font-bold text-blue-900 dark:text-blue-300 mb-2">Share & Earn</h1>
            <p className="text-lg text-gray-700 dark:text-gray-300 mb-4">
              Invite friends to FindA.Sale. Earn XP when they join, and much more when they first buy something.
            </p>
            <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-4 inline-block max-w-xl text-left space-y-2 text-sm text-blue-800 dark:text-blue-200">
              <p>
                <span className="font-bold">{REFERRAL_XP.signup} XP</span> {REFERRAL_SIGNUP_TEXT}.
              </p>
              <p>
                <span className="font-bold">{REFERRAL_XP.firstPurchase} XP</span> {REFERRAL_PURCHASE_TEXT}.
              </p>
            </div>
          </div>

          {/* Referral Link Section */}
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-8 mb-8">
            <h2 className="text-2xl font-bold text-gray-900 dark:text-white mb-6">Your Referral Link</h2>

            {data?.referralLink ? (
              <div className="space-y-4">
                {/* Link Display */}
                <div className="bg-gray-50 dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg p-4 flex items-center justify-between">
                  <code className="text-sm text-gray-700 dark:text-gray-300 break-all">
                    {data.referralLink}
                  </code>
                  <button
                    onClick={handleCopyLink}
                    className={`ml-4 px-4 py-2 rounded-lg font-semibold transition ${
                      copied
                        ? 'bg-green-700 text-white'
                        : 'bg-blue-600 hover:bg-blue-700 text-white'
                    }`}
                  >
                    {copied ? '✓ Copied!' : 'Copy'}
                  </button>
                </div>

                {/* Share Buttons */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mt-6">
                  <button
                    onClick={() => handleShare('whatsapp')}
                    className="p-3 bg-green-700 hover:bg-green-800 text-white rounded-lg font-semibold transition flex items-center justify-center"
                    title="Share on WhatsApp"
                  >
                    <span className="text-xl">💬</span>
                  </button>
                  <button
                    onClick={() => handleShare('sms')}
                    className="p-3 bg-blue-500 hover:bg-blue-600 text-white rounded-lg font-semibold transition flex items-center justify-center"
                    title="Share via SMS"
                  >
                    <span className="text-xl">📱</span>
                  </button>
                  <button
                    onClick={() => handleShare('email')}
                    className="p-3 bg-gray-500 hover:bg-gray-600 text-white rounded-lg font-semibold transition flex items-center justify-center"
                    title="Share via Email"
                  >
                    <span className="text-xl">✉️</span>
                  </button>
                  <button
                    onClick={() => handleShare('twitter')}
                    className="p-3 bg-cyan-500 hover:bg-cyan-600 text-white rounded-lg font-semibold transition flex items-center justify-center"
                    title="Share on Twitter"
                  >
                    <span className="text-xl">𝕏</span>
                  </button>
                  <button
                    onClick={handleCopyLink}
                    className="p-3 bg-indigo-500 hover:bg-indigo-600 text-white rounded-lg font-semibold transition flex items-center justify-center"
                    title="Copy Link"
                  >
                    <span className="text-xl">🔗</span>
                  </button>
                </div>
              </div>
            ) : (
              <p className="text-gray-600 dark:text-gray-400">Unable to load referral link. Please try again.</p>
            )}
          </div>

          {/* Stats Section */}
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-8">
            <h2 className="text-2xl font-bold text-gray-900 dark:text-white mb-6">Your Referral Stats</h2>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
              <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-6 text-center">
                <div className="text-4xl font-bold text-blue-600 dark:text-blue-400">
                  {joined}
                </div>
                <p className="text-gray-700 dark:text-gray-300 mt-2">Friends Joined</p>
              </div>

              <div className="bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-lg p-6 text-center">
                <div className="text-4xl font-bold text-green-600 dark:text-green-400">
                  {bonusesPaid}
                </div>
                <p className="text-gray-700 dark:text-gray-300 mt-2">Purchase Bonuses Paid</p>
              </div>

              <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg p-6 text-center">
                <div className="text-4xl font-bold text-amber-600 dark:text-amber-400">
                  {waiting}
                </div>
                <p className="text-gray-700 dark:text-gray-300 mt-2">No Purchase Bonus Yet</p>
              </div>
            </div>
          </div>

          {/* Back to Dashboard */}
          <div className="mt-8 text-center">
            <Link
              href="/shopper/dashboard"
              className="inline-block px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg transition"
            >
              ← Back to Dashboard
            </Link>
          </div>
        </div>
      </div>
    </>
  );
}
