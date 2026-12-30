/**
 * Feature #40+#44: Hub Management Page
 * Edit hub details, set event date, and manage member sales
 */

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/router';
import Head from 'next/head';
import Link from 'next/link';
import { useHubById, useUpdateHub, useSetHubEvent } from '../../../../hooks/useHubs';
import HubManagementNav from '../../../../components/HubManagementNav';
import AddressAutocomplete from '../../../../components/AddressAutocomplete';
import api from '../../../../lib/api';
import { addressLine, knownAddress, locateTypedAddress, splitTypedAddress, type PlacedAddress } from '../../../../lib/typedAddress';
import { useAuth } from '../../../../components/AuthContext';
import { useToast } from '../../../../components/ToastContext';
import TierGate from '../../../../components/TierGate';
import { useQueryClient } from '@tanstack/react-query';

export default function HubManagePage() {
  const router = useRouter();
  const { hubId } = router.query;
  const { user } = useAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();

  const [editMode, setEditMode] = useState(false);
  const [showEventForm, setShowEventForm] = useState(false);
  const [eventDate, setEventDate] = useState('');
  const [eventName, setEventName] = useState('');
  const [formData, setFormData] = useState({
    name: '',
    description: '',
    address: '',
    city: '',
    state: '',
    zip: '',
    phone: '',
    contactEmail: '',
    hoursText: '',
    /** The address whose position is known: the suggestion picked last, or the line looked up last. */
    placed: null as PlacedAddress | null,
  });
  const latestForm = useRef(formData);
  latestForm.current = formData;

  const [isLocating, setIsLocating] = useState(false);

  const { data, isLoading } = useHubById(hubId as string, { enabled: !!hubId });
  const updateHubMutation = useUpdateHub(hubId as string);
  const setEventMutation = useSetHubEvent(hubId as string);

  // Populate form state from the real fetched hub once it loads (or changes, e.g.
  // after a save invalidates+refetches). Previously this page never fetched real
  // data at all -- formData stayed at its all-empty defaults forever, rendering
  // "N/A" for every hub (confirmed live in production, S-hubs-followup).
  useEffect(() => {
    if (!data?.hub) return;
    setFormData({
      name: data.hub.name || '',
      description: data.hub.description || '',
      address: data.hub.address || '',
      city: data.hub.city || '',
      state: data.hub.state || '',
      zip: data.hub.zip || '',
      phone: data.hub.phone || '',
      contactEmail: data.hub.contactEmail || '',
      hoursText: data.hub.hoursText || '',
      placed: null,
    });
    if (data.hub.saleDate) {
      // Build a local-time datetime-local string from the stored UTC timestamp
      // (toISOString() is always UTC and was showing organizers the wrong local time
      // when reopening this form -- same bug class fixed elsewhere today).
      const _d = new Date(data.hub.saleDate);
      const _localEventDate = `${_d.getFullYear()}-${String(_d.getMonth() + 1).padStart(2, '0')}-${String(_d.getDate()).padStart(2, '0')}T${String(_d.getHours()).padStart(2, '0')}:${String(_d.getMinutes()).padStart(2, '0')}`;
      setEventDate(_localEventDate);
    }
    if (data.hub.eventName) {
      setEventName(data.hub.eventName);
    }
  }, [data]);

  /** Where the hub is now. */
  const onFile: PlacedAddress | null = data?.hub
    ? {
        address: data.hub.address || '', city: data.hub.city || '', state: data.hub.state || '', zip: data.hub.zip || '',
        lat: data.hub.lat ?? 0, lng: data.hub.lng ?? 0,
      }
    : null;
  const shown = formData.address.trim() ? knownAddress(formData.address, [formData.placed, onFile]) : null;
  const toLookUp = shown ? null : splitTypedAddress(formData.address, formData);

  const handleSaveHub = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onFile) {
      showToast('This hub could not be loaded. Please refresh the page.', 'error');
      return;
    }
    setIsLocating(true);
    // Without an address the hub stays where it is.
    const found = formData.address.trim()
      ? await locateTypedAddress(formData.address, formData, [formData.placed, onFile], api.get)
      : { ...onFile, address: '' };
    setIsLocating(false);
    const { placed, ...latest } = latestForm.current; // may have been corrected during the lookup
    if (latest.address !== formData.address || placed !== formData.placed) {
      showToast('The address was changed while we looked it up. Please save again.', 'error');
      return;
    }
    if ('problem' in found) {
      showToast(found.problem, 'error');
      return;
    }
    const hub = { ...latest, ...found };
    const { lat: _lat, lng: _lng, ...parts } = found;
    setFormData((prev) => ({ ...prev, ...parts, placed: found }));
    try {
      await updateHubMutation.mutateAsync(hub);
      queryClient.invalidateQueries({ queryKey: ['hubs', 'my'] });
      queryClient.invalidateQueries({ queryKey: ['hubs', 'byId', hubId] });
      setEditMode(false);
      showToast('Hub updated successfully', 'success');
    } catch (err) {
      // useUpdateHub already carries the server message (e.g. the TEAMS plan requirement).
      showToast(err instanceof Error && err.message ? err.message : 'Failed to update hub', 'error');
    }
  };

  const handleSetEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await setEventMutation.mutateAsync({
        // Bug fix (2026-08-08, same P1 data-corruption class as add-items.tsx
        // auctionEndTime fix): eventDate is a naive local string from
        // <input type="datetime-local"> (no timezone info). Sending it unconverted
        // meant the backend (Node, running in UTC) parsed it via `new Date(str)` AS IF
        // it were already UTC -- so an organizer picking a local time got the hub event
        // date stored hours off. Convert to a proper UTC ISO string before sending.
        saleDate: eventDate ? new Date(eventDate).toISOString() : eventDate,
        eventName: eventName,
      });
      queryClient.invalidateQueries({ queryKey: ['hubs', 'my'] });
      queryClient.invalidateQueries({ queryKey: ['hubs', 'byId', hubId] });
      setShowEventForm(false);
      showToast('Event date set successfully', 'success');
    } catch (err) {
      showToast(err instanceof Error && err.message ? err.message : 'Failed to set event date', 'error');
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-sage-50 dark:bg-gray-900 flex items-center justify-center">
        <div className="animate-pulse">Loading hub...</div>
      </div>
    );
  }

  return (
    <>
      <Head>
        <title>Manage Hub - FindA.Sale</title>
        <meta name="description" content="Manage your sale hub" />
      </Head>

      <TierGate
        requiredTier="TEAMS"
        featureName="Market Hubs"
        description="Organize multi-vendor events like flea markets, antique malls, popup markets, and farmers markets."
      >
      <div className="min-h-screen bg-gradient-to-b from-sage-50 to-white dark:from-gray-900 dark:to-gray-900">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
          {/* Navigation */}
          <Link href="/organizer/hubs" className="text-sage-600 dark:text-sage-300 hover:text-sage-700 dark:hover:text-sage-200 font-medium mb-6 inline-block">
            ← Back to Hubs
          </Link>

          {hubId && <HubManagementNav hubId={hubId as string} />}

          <h1 className="text-3xl font-bold text-warm-900 dark:text-gray-100 mb-8">Manage Hub</h1>

          {data?.hub?.slug && data.hub.isActive !== false && (
            <Link
              href={`/hubs/${data.hub.slug}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block mb-6 text-sm font-medium text-amber-600 hover:text-amber-700 dark:text-amber-400"
            >
              View public page →
            </Link>
          )}

          {/* deleteHub is a soft close (isActive: false) and this page still loads a closed
              hub perfectly happily, so say so up front rather than letting somebody edit a
              market shoppers can no longer see. */}
          {data?.hub?.isActive === false && (
            <div
              role="status"
              className="mb-8 p-4 rounded-lg border-2 border-warm-400 bg-warm-100 dark:bg-gray-800 dark:border-gray-500"
            >
              <p className="text-base font-bold text-warm-900 dark:text-gray-100">
                This market is closed.
              </p>
              <p className="mt-1 text-base text-warm-800 dark:text-gray-300">
                It is off the public site. Shoppers cannot find it. Your records are kept, and
                you can reopen it whenever you want.
              </p>
              <Link
                href="/organizer/hubs"
                className="mt-3 inline-flex items-center justify-center min-h-[48px] px-5 py-3 text-base font-semibold rounded-lg bg-sage-700 hover:bg-sage-600 text-white"
              >
                Go to my markets to reopen it
              </Link>
            </div>
          )}

          {/* Hub Details Section */}
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-8 mb-8">
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-xl font-bold text-sage-900 dark:text-sage-100">Hub Details</h2>
              <button
                onClick={() => setEditMode(!editMode)}
                className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                  editMode
                    ? 'bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 hover:bg-red-100'
                    : 'bg-sage-50 dark:bg-sage-900/30 text-sage-700 dark:text-sage-300 hover:bg-sage-100 dark:hover:bg-sage-900/50'
                }`}
              >
                {editMode ? 'Cancel' : 'Edit'}
              </button>
            </div>

            {editMode ? (
              <form onSubmit={handleSaveHub} className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Hub Name</label>
                  <input
                    type="text"
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                    required
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Description</label>
                  <textarea
                    value={formData.description}
                    onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                    rows={4}
                  />
                </div>

                <div>
                  <label htmlFor="hubAddress" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                    Address
                  </label>
                  {/* 2026-09-25 (Patrick correction): this used to be two raw numeric lat/lng
                      inputs a non-technical mall owner had no way to fill in correctly, and the
                      address itself had no edit field at all. Reuses the same AddressAutocomplete
                      create.tsx uses so address and lat/lng always move together. */}
                  <AddressAutocomplete
                    id="hubAddress"
                    name="address"
                    value={formData.address}
                    onChange={(e) => setFormData((prev) => ({ ...prev, address: e.target.value }))}
                    onSuggestionSelected={(suggestion) =>
                      setFormData((prev) => ({
                        ...prev,
                        address: suggestion.address,
                        city: suggestion.city,
                        state: suggestion.state,
                        zip: suggestion.zip,
                        placed: suggestion,
                      }))
                    }
                    placeholder="123 Main St, Grand Rapids, MI"
                  />
                  <p className="text-sm text-gray-600 dark:text-gray-400 mt-2">
                    {shown
                      ? `📍 ${addressLine(shown)}`
                      : toLookUp
                        ? `We'll look up ${addressLine(toLookUp)} when you save. For another town, type the city, state and ZIP too.`
                        : 'Without a pick from the suggestions, we look up the typed address when you save. Type it in full: street, city, state and ZIP.'}
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Phone</label>
                  <input
                    type="tel"
                    value={formData.phone}
                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                    placeholder="(269) 555-0100"
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Contact Email</label>
                  <input
                    type="email"
                    value={formData.contactEmail}
                    onChange={(e) => setFormData({ ...formData, contactEmail: e.target.value })}
                    placeholder="info@example.com"
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Hours</label>
                  <input
                    type="text"
                    value={formData.hoursText}
                    onChange={(e) => setFormData({ ...formData, hoursText: e.target.value })}
                    placeholder="Sat-Sun 9am-4pm"
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                  />
                </div>

                <button
                  type="submit"
                  className="w-full bg-sage-600 hover:bg-sage-700 text-white font-medium py-2 rounded-lg transition-colors"
                  disabled={updateHubMutation.isPending || isLocating}
                >
                  {updateHubMutation.isPending || isLocating ? 'Saving...' : 'Save Changes'}
                </button>
              </form>
            ) : (
              <div className="space-y-4">
                <div>
                  <p className="text-sm text-gray-600 dark:text-gray-400">Hub Name</p>
                  <p className="text-lg font-semibold text-sage-900 dark:text-sage-100">{formData.name || 'N/A'}</p>
                </div>
                <div>
                  <p className="text-sm text-gray-600 dark:text-gray-400">Description</p>
                  <p className="text-gray-700 dark:text-gray-300">{formData.description || 'No description'}</p>
                </div>
                <div>
                  <p className="text-sm text-gray-600 dark:text-gray-400">Address</p>
                  <p className="text-gray-700 dark:text-gray-300">{formData.address || 'No address set'}</p>
                </div>
                <div>
                  <p className="text-sm text-gray-600 dark:text-gray-400">Phone</p>
                  <p className="text-gray-700 dark:text-gray-300">{formData.phone || 'No phone set'}</p>
                </div>
                <div>
                  <p className="text-sm text-gray-600 dark:text-gray-400">Contact Email</p>
                  <p className="text-gray-700 dark:text-gray-300">{formData.contactEmail || 'No contact email set'}</p>
                </div>
                <div>
                  <p className="text-sm text-gray-600 dark:text-gray-400">Hours</p>
                  <p className="text-gray-700 dark:text-gray-300">{formData.hoursText || 'No hours set'}</p>
                </div>
              </div>
            )}
          </div>

          {/* Neighborhood Sale Day Section */}
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-8 mb-8">
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-xl font-bold text-sage-900 dark:text-sage-100">🎉 Neighborhood Sale Day</h2>
              <button
                onClick={() => setShowEventForm(!showEventForm)}
                className="px-4 py-2 bg-sage-50 dark:bg-sage-900/30 text-sage-700 dark:text-sage-300 hover:bg-sage-100 dark:hover:bg-sage-900/50 rounded-lg text-sm font-medium transition-colors"
              >
                {showEventForm ? 'Cancel' : 'Set Event Date'}
              </button>
            </div>

            {showEventForm ? (
              <form onSubmit={handleSetEvent} className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Event Name</label>
                  <input
                    type="text"
                    value={eventName}
                    onChange={(e) => setEventName(e.target.value)}
                    placeholder="e.g., Spring Cleanup Sale Weekend"
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Event Date</label>
                  <input
                    type="datetime-local"
                    value={eventDate}
                    onChange={(e) => setEventDate(e.target.value)}
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                  />
                </div>

                <button
                  type="submit"
                  className="w-full bg-sage-600 hover:bg-sage-700 text-white font-medium py-2 rounded-lg transition-colors"
                  disabled={setEventMutation.isPending}
                >
                  {setEventMutation.isPending ? 'Saving...' : 'Set Event Date'}
                </button>
              </form>
            ) : (
              <div>
                <p className="text-gray-700 dark:text-gray-300">
                  {eventDate ? (
                    <>
                      📅 {new Date(eventDate).toLocaleDateString()} {eventName && `- ${eventName}`}
                    </>
                  ) : (
                    'No event date set yet'
                  )}
                </p>
              </div>
            )}
          </div>

          {/* Close this market.
              The confirmation step itself lives on /organizer/hubs so there is exactly one
              copy of it. This section states the same facts and hands the organizer over
              with ?close=<hubId>, which opens the confirmation for this market on arrival.
              The counts come from hubController.getMyHub and are the SAME four numbers
              deleteHub refuses on, so this never offers a button the server then rejects. */}
          {data?.hub && data.hub.isActive !== false && (
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-8 mb-8">
              <h2 className="text-xl font-bold text-warm-900 dark:text-gray-100 mb-4">
                Close this market
              </h2>

              {data.hub.canClose === false ? (
                <>
                  <p className="text-base text-warm-800 dark:text-gray-200">
                    You cannot close this market yet. Vendors are still counting on it:
                  </p>
                  <ul className="mt-3 list-disc pl-5 space-y-2 text-base font-medium text-warm-800 dark:text-gray-200">
                    {(data.hub.confirmedBoothCount ?? 0) > 0 && (
                      <li>
                        {data.hub.confirmedBoothCount} confirmed vendor booth
                        {data.hub.confirmedBoothCount === 1 ? '' : 's'} can still sell here.
                      </li>
                    )}
                    {(data.hub.awaitingConfirmationCount ?? 0) > 0 && (
                      <li>
                        {data.hub.awaitingConfirmationCount} vendors claimed a booth and are waiting
                        for your answer.
                      </li>
                    )}
                    {(data.hub.openCartCount ?? 0) > 0 && (
                      <li>{data.hub.openCartCount} register sales are still open.</li>
                    )}
                    {(data.hub.unfinishedPayoutCount ?? 0) > 0 && (
                      <li>{data.hub.unfinishedPayoutCount} vendor payouts have not finished.</li>
                    )}
                  </ul>
                  <p className="mt-3 text-base text-warm-800 dark:text-gray-200">
                    Sort those out first. Closing now would pull the market out from under a vendor
                    who is still trading in it.
                  </p>
                  <Link
                    href={`/organizer/hubs/${hubId}/vendor-booths`}
                    className="mt-4 inline-flex items-center justify-center min-h-[48px] w-full sm:w-auto px-5 py-3 text-base font-semibold rounded-lg bg-amber-600 hover:bg-amber-700 text-white"
                  >
                    Go to the vendor booths
                  </Link>
                </>
              ) : (
                <>
                  <p className="text-base text-warm-800 dark:text-gray-200">
                    This takes the market off FindA.Sale. Shoppers will not find it any more.
                  </p>
                  <p className="mt-2 text-base text-warm-800 dark:text-gray-200">
                    Nothing is erased. Your sales, payouts and receipts are kept, and you can reopen
                    the market whenever you want.
                  </p>
                  <Link
                    href={`/organizer/hubs?close=${hubId}`}
                    className="mt-4 inline-flex items-center justify-center min-h-[48px] w-full sm:w-auto px-5 py-3 text-base font-semibold rounded-lg border-2 border-warm-400 dark:border-gray-500 bg-white dark:bg-gray-700 text-warm-900 dark:text-gray-100 hover:bg-warm-100 dark:hover:bg-gray-600"
                  >
                    Close this market
                  </Link>
                </>
              )}
            </div>
          )}
        </div>
      </div>
      </TierGate>
    </>
  );
}
