/**
 * Admin: business listings people claimed with the form, and answering them (2026-12-28).
 * Backend: /api/organizers/admin/claim-requests (services/claimRequestService.ts). One-click claims by signed-in people
 * don't come here: the unproven ones are on /admin/verification.
 */
import React, { useEffect, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import api from '../../lib/api';
import { loginPath } from '../../lib/loginArrival';

interface Claim {
  id: string;
  claimantName: string;
  claimantEmail: string;
  message: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  createdAt: string;
  emailVerifiedAt: string | null;
  reviewedAt: string | null;
  proof: 'email_domain_match' | 'email_on_file' | null;
  organizer: { id: string; businessName: string; isClaimed: boolean };
}

const PROOF = {
  email_domain_match: "Their address is at the business's own domain",
  email_on_file: 'Their address is the one we have for the business',
};

const th = 'text-left px-3 py-2 text-gray-600 dark:text-gray-300 font-medium whitespace-nowrap';
const td = 'px-3 py-2 text-gray-900 dark:text-gray-100 align-top';
const button = 'min-h-[44px] px-3 text-sm font-medium hover:underline disabled:opacity-50';

export default function ClaimsPage() {
  const router = useRouter();
  const [claims, setClaims] = useState<Claim[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [answering, setAnswering] = useState('');

  const load = () => {
    setError('');
    api
      .get('/organizers/admin/claim-requests')
      .then((res) => setClaims(res.data))
      .catch((err) => {
        if (err.response?.status === 401 || err.response?.status === 403) router.push(loginPath());
        else setError("Couldn't load the claims.");
      });
  };

  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps

  const answer = async (claim: Claim, what: 'approve' | 'reject') => {
    const question = what === 'approve'
      ? `Give "${claim.organizer.businessName}" to ${claim.claimantEmail}? They will be able to run it, and we email them.`
      : `Reject the claim by ${claim.claimantEmail} for "${claim.organizer.businessName}"? They are not told.`;
    if (!window.confirm(question)) return;
    setAnswering(claim.id);
    setNotice('');
    try {
      const res = await api.post(`/organizers/admin/claim-requests/${claim.id}/${what}`);
      load();
      setNotice(res.data.message);
    } catch (err: any) {
      setError(err.response?.data?.message || "That didn't go through. Try again.");
    } finally {
      setAnswering('');
    }
  };

  const fmt = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const state = (c: Claim): string => {
    if (c.status === 'REJECTED') return `Rejected ${c.reviewedAt ? fmt(c.reviewedAt) : ''}`;
    if (c.status === 'APPROVED') return c.organizer.isClaimed ? `Approved ${c.reviewedAt ? fmt(c.reviewedAt) : ''}` : 'Approved, waiting for them to create an account';
    if (c.organizer.isClaimed) return 'Claimed by someone else meanwhile';
    return c.emailVerifiedAt ? 'Waiting for your answer' : 'They have not confirmed their address yet';
  };
  const canApprove = (c: Claim) => c.status === 'PENDING' && !!c.emailVerifiedAt && !c.organizer.isClaimed;
  const sorted = claims && [...claims].sort((a, b) => Number(canApprove(b)) - Number(canApprove(a)));

  return (
    <>
      <Head>
        <title>Listing claims. Admin | FindA.Sale</title>
      </Head>
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
        <div className="max-w-7xl mx-auto px-4 py-8">
          <Link href="/admin" className="text-sm text-violet-600 dark:text-violet-400 hover:underline">
            ← Admin
          </Link>
          <h1 className="mt-2 text-2xl font-bold text-gray-900 dark:text-gray-100">Listing claims</h1>
          <p className="mt-1 mb-6 text-sm text-gray-500 dark:text-gray-400">
            People who say a business listing is theirs. Approving gives them the listing; without an account they get an
            email with a link to create one first. Claims by people who were signed in are under{' '}
            <Link href="/admin/verification" className="text-violet-600 dark:text-violet-400 hover:underline">Verification</Link>.
          </p>

          {error && (
            <div className="mb-4 flex items-center gap-3" role="alert">
              <p className="text-red-600 dark:text-red-400">{error}</p>
              <button type="button" onClick={load} className="min-h-[44px] px-3 text-sm underline text-gray-700 dark:text-gray-300">
                Reload
              </button>
            </div>
          )}
          {notice && <p className="mb-4 text-green-700 dark:text-green-400" role="status">{notice}</p>}
          {!claims && !error && <p className="text-gray-500 dark:text-gray-400">Loading…</p>}
          {claims?.length === 0 && <p className="text-sm text-gray-500 dark:text-gray-400">No one has claimed a listing yet.</p>}

          {!!sorted?.length && (
            <div className="bg-white dark:bg-gray-800 shadow rounded-lg overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/50">
                    <th className={th}>When</th>
                    <th className={th}>Listing</th>
                    <th className={th}>Who</th>
                    <th className={th}>What they wrote</th>
                    <th className={th}>Now</th>
                    <th className={th}><span className="sr-only">Answer</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {sorted.map((c) => (
                    <tr key={c.id}>
                      <td className={`${td} whitespace-nowrap`}>{fmt(c.createdAt)}</td>
                      <td className={td}>
                        <Link href={`/organizers/${c.organizer.id}`} className="text-violet-600 dark:text-violet-400 hover:underline">
                          {c.organizer.businessName}
                        </Link>
                      </td>
                      <td className={td}>
                        <span className="block">{c.claimantName}</span>
                        <span className="block text-xs text-gray-500 dark:text-gray-400 break-all">{c.claimantEmail}</span>
                        <span className={`block text-xs ${c.proof ? 'text-green-700 dark:text-green-400' : 'text-amber-700 dark:text-amber-400'}`}>
                          {c.proof ? PROOF[c.proof] : 'Nothing ties this address to the business'}
                        </span>
                      </td>
                      <td className={`${td} max-w-xs whitespace-pre-wrap break-words`}>{c.message}</td>
                      <td className={td}>{state(c)}</td>
                      <td className={`${td} whitespace-nowrap`}>
                        {canApprove(c) && (
                          <button type="button" disabled={answering === c.id} onClick={() => answer(c, 'approve')} className={`${button} text-violet-600 dark:text-violet-400`}>
                            Approve
                          </button>
                        )}
                        {c.status === 'PENDING' && (
                          <button type="button" disabled={answering === c.id} onClick={() => answer(c, 'reject')} className={`${button} text-gray-600 dark:text-gray-300`}>
                            Reject
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
