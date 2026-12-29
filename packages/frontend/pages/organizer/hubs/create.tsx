/**
 * Feature #40: Create Hub Page
 * Form to create a new sale hub
 */

import { useRef, useState } from 'react';
import { useRouter } from 'next/router';
import Head from 'next/head';
import Link from 'next/link';
import { useCreateHub } from '../../../hooks/useHubs';
import { useAuth } from '../../../components/AuthContext';
import { useToast } from '../../../components/ToastContext';
import { useQueryClient } from '@tanstack/react-query';
import AddressAutocomplete from '../../../components/AddressAutocomplete';
import api from '../../../lib/api';
import { addressLine, knownAddress, locateTypedAddress, splitTypedAddress, type PlacedAddress } from '../../../lib/typedAddress';
import TierGate from '../../../components/TierGate';

function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

export default function CreateHubPage() {
  const router = useRouter();
  const { user } = useAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const createHubMutation = useCreateHub();

  const [formData, setFormData] = useState({
    name: '',
    slug: '',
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

  const handleNameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const name = e.target.value;
    setFormData((prev) => ({
      ...prev,
      name,
      slug: generateSlug(name),
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!formData.name.trim()) {
      showToast('Please enter a hub name', 'error');
      return;
    }

    if (!formData.slug.trim()) {
      showToast('Please enter a valid slug', 'error');
      return;
    }

    setIsLocating(true);
    const found = await locateTypedAddress(formData.address, formData, [formData.placed], api.get);
    setIsLocating(false);
    const { placed, ...latest } = latestForm.current; // may have been corrected during the lookup
    if (latest.address !== formData.address || placed !== formData.placed) {
      showToast('The address was changed while we looked it up. Please press Create Hub again.', 'error');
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
      const result = await createHubMutation.mutateAsync(hub);
      queryClient.invalidateQueries({ queryKey: ['hubs', 'my'] });

      // Redirect to manage page
      await router.push(`/organizer/hubs/${result.hubId}/manage`);
    } catch (err) {
      console.error('Error creating hub:', err);
      showToast(err instanceof Error ? err.message : 'Failed to create hub', 'error');
    }
  };

  const shown = knownAddress(formData.address, [formData.placed]);
  const toLookUp = shown ? null : splitTypedAddress(formData.address, formData);

  if (!user?.roles || !user.roles.includes('ORGANIZER')) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <h1 className="text-2xl font-bold mb-4">Access Denied</h1>
          <p className="text-gray-600 dark:text-gray-400 mb-6">You must be an organizer to create hubs.</p>
          <Link href="/" className="text-sage-600 dark:text-sage-300 hover:text-sage-700 dark:hover:text-sage-200 font-medium">
            Back to Home
          </Link>
        </div>
      </div>
    );
  }

  return (
    <>
      <Head>
        <title>Create Hub - FindA.Sale</title>
        <meta name="description" content="Create a new sale hub" />
      </Head>

      {/* Market Hubs are TEAMS (decisions-log S436). The API enforces the same tier. */}
      <TierGate requiredTier="TEAMS" featureName="Market Hubs" description="Organize multi-vendor events like flea markets, antique malls, popup markets, and farmers markets.">
      <div className="min-h-screen bg-gradient-to-b from-sage-50 to-white dark:from-gray-900 dark:to-gray-900">
        <div className="max-w-2xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
          {/* Navigation */}
          <Link href="/organizer/hubs" className="text-sage-600 dark:text-sage-300 hover:text-sage-700 dark:hover:text-sage-200 font-medium mb-6 inline-block">
            ← Back to Hubs
          </Link>

          {/* Header */}
          <h1 className="text-3xl font-bold text-sage-900 dark:text-sage-100 mb-2">Create a New Hub</h1>
          <p className="text-gray-600 dark:text-gray-400 mb-8">
            Set up a flea market, antique mall, popup market, or farmers market. Vendors claim their own
            booth inside this hub, with their own booth fee, revenue share, and payouts.
          </p>

          {/* Form */}
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-8">
            <form onSubmit={handleSubmit} className="space-y-6">
              {/* Hub Name */}
              <div>
                <label htmlFor="name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Hub Name *
                </label>
                <input
                  id="name"
                  type="text"
                  value={formData.name}
                  onChange={handleNameChange}
                  placeholder="e.g., My First Hub"
                  className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                  required
                />
                <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">This is the public name shoppers will see</p>
              </div>

              {/* Slug */}
              <div>
                <label htmlFor="slug" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  URL Slug *
                </label>
                <input
                  id="slug"
                  type="text"
                  value={formData.slug}
                  onChange={(e) => setFormData({ ...formData, slug: e.target.value })}
                  placeholder="downtown-sales-weekend"
                  className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                  required
                />
                <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                  Auto-generated from name. Must be unique across all hubs.
                </p>
              </div>

              {/* Description */}
              <div>
                <label htmlFor="description" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Description
                </label>
                <textarea
                  id="description"
                  value={formData.description}
                  onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  placeholder="Tell shoppers about this hub, the types of items, neighborhood, etc."
                  rows={4}
                  className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                />
              </div>

              {/* Location */}
              <div className="border-t border-gray-200 dark:border-gray-700 pt-6">
                <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-4">Venue Address</h3>
                <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
                  Where is this market or mall located? Start typing and pick your address from the
                  suggestions below, or type it in full: street, city, state and ZIP.
                </p>

                <label htmlFor="address" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Address *
                </label>
                <AddressAutocomplete
                  id="address"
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
                  required
                />

                <p className="text-sm text-gray-600 dark:text-gray-400 mt-3">
                  {shown
                    ? `📍 ${addressLine(shown)}`
                    : toLookUp
                      ? `We'll look up ${addressLine(toLookUp)} when you save. For another town, type the city, state and ZIP too.`
                      : 'Without a pick from the suggestions, we look up the typed address when you save. Type it in full: street, city, state and ZIP.'}
                </p>
              </div>

              {/* Contact & Hours (2026-09-25) -- so booths and shoppers have something to go
                  on: a mall front-desk phone/email and posted hours, none of which existed
                  anywhere on a hub before this. All optional. */}
              <div className="border-t border-gray-200 dark:border-gray-700 pt-6">
                <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-4">Contact & Hours</h3>
                <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
                  Optional, but shoppers and vendors will see this on the public page.
                </p>

                <div className="space-y-4">
                  <div>
                    <label htmlFor="phone" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                      Phone
                    </label>
                    <input
                      id="phone"
                      type="tel"
                      value={formData.phone}
                      onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                      placeholder="(269) 555-0100"
                      className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                    />
                  </div>

                  <div>
                    <label htmlFor="contactEmail" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                      Contact Email
                    </label>
                    <input
                      id="contactEmail"
                      type="email"
                      value={formData.contactEmail}
                      onChange={(e) => setFormData({ ...formData, contactEmail: e.target.value })}
                      placeholder="info@example.com"
                      className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                    />
                  </div>

                  <div>
                    <label htmlFor="hoursText" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                      Hours
                    </label>
                    <input
                      id="hoursText"
                      type="text"
                      value={formData.hoursText}
                      onChange={(e) => setFormData({ ...formData, hoursText: e.target.value })}
                      placeholder="Sat-Sun 9am-4pm"
                      className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-sage-500 focus:border-transparent"
                    />
                  </div>
                </div>
              </div>

              {/* Submit */}
              <div className="flex gap-3 pt-6 border-t border-gray-200 dark:border-gray-700">
                <button
                  type="submit"
                  disabled={createHubMutation.isPending || isLocating}
                  className="flex-1 bg-sage-600 hover:bg-sage-700 disabled:opacity-50 text-white font-medium py-3 rounded-lg transition-colors"
                >
                  {createHubMutation.isPending || isLocating ? 'Creating Hub...' : 'Create Hub'}
                </button>
                <Link
                  href="/organizer/hubs"
                  className="flex-1 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300 font-medium py-3 rounded-lg transition-colors text-center"
                >
                  Cancel
                </Link>
              </div>

              {createHubMutation.error && (
                <div className="p-4 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-300 text-sm">
                  {createHubMutation.error instanceof Error
                    ? createHubMutation.error.message
                    : 'Failed to create hub'}
                </div>
              )}
            </form>
          </div>
        </div>
      </div>
      </TierGate>
    </>
  );
}
