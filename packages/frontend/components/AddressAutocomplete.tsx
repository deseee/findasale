/**
 * AddressAutocomplete.tsx
 *
 * Address input with autocomplete suggestions from Nominatim (OpenStreetMap).
 * When user selects a suggestion, auto-fills city, state, zip, and lat/lng.
 *
 * OpenStreetMap's usage policy doesn't allow autocomplete on its public server, so until there is a provider for it this
 * asks as little as it can: after a real pause in the typing, for a text long enough to mean something, and once per text.
 */

import { useState, useRef, useEffect } from 'react';
import api from '../lib/api';

interface AddressSuggestion {
  displayName: string;
  lat: number;
  lng: number;
  address: string;
  city: string;
  state: string;
  zip: string;
}

const MIN_LENGTH = 6; // the same as SUGGESTION_MIN_LENGTH in geocodeController.ts
const TYPING_PAUSE_MS = 1000;
/** What was already answered since the page was loaded, by text. */
const answered = new Map<string, AddressSuggestion[]>();
const normalized = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

interface AddressAutocompleteProps {
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onSuggestionSelected?: (suggestion: AddressSuggestion) => void;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  id?: string;
  name?: string;
}

const AddressAutocomplete = ({
  value,
  onChange,
  onSuggestionSelected,
  placeholder = '123 Main St',
  required = false,
  disabled = false,
  id = 'address-autocomplete',
  name = 'address',
}: AddressAutocompleteProps) => {
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isBusy, setIsBusy] = useState(false); // the lookup couldn't be made, which is not "no such address"
  // Fix (2026-09-25, vendor-booth-hub-autofill-adr follow-up): tracks whether the organizer
  // is actually focused in this field. A programmatic value change -- the Create Sale
  // wizard's hub auto-fill, or re-selecting a suggestion -- used to pop the suggestions
  // dropdown open with irrelevant nationwide matches (the debounced fetch effect below
  // fired on any `value` change with no focus check). Gating both the fetch and the open
  // on focus means the dropdown only ever appears while the organizer is actually typing.
  const [isFocused, setIsFocused] = useState(false);
  const debounceTimer = useRef<NodeJS.Timeout | null>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);
  // 2026-10-23 (first-sale QA): the list stayed open over the City field and swallowed clicks there.
  // Causes: a request still in flight when the organizer left the field re-opened the list after blur,
  // and the list had no z-order above the next fields. focusedRef + requestSeq drop late responses;
  // the list closes on blur, Escape and select; suggestion buttons keep focus on mousedown.
  const focusedRef = useRef(false);
  const requestSeq = useRef(0);
  const typedRef = useRef(false); // whether the text was typed, not picked or filled in: only then is there anything to suggest

  // Close suggestions when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (suggestionsRef.current && !suggestionsRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Debounced autocomplete fetch
  useEffect(() => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);

    requestSeq.current += 1; // any response still in flight is now stale
    setIsBusy(false);
    const text = normalized(value || '');
    if (text.length < MIN_LENGTH || !isFocused || !typedRef.current) {
      setSuggestions([]);
      setIsOpen(false);
      setIsLoading(false);
      return;
    }

    const known = answered.get(text);
    if (known) {
      setSuggestions(known);
      setIsOpen(true);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);

    debounceTimer.current = setTimeout(async () => {
      const seq = ++requestSeq.current;
      try {
        const response = await api.get('/geocode/autocomplete', {
          params: { q: text, countrycodes: 'us' },
        });

        const suggestions = response.data.map((item: any) => ({
          displayName: item.display_name,
          lat: parseFloat(item.lat),
          lng: parseFloat(item.lon),
          address: item.address || '',
          city: item.city || item.town || item.village || '',
          state: item.state || '',
          zip: item.postcode || '',
        })).slice(0, 5); // Limit to 5 suggestions

        answered.set(text, suggestions);
        if (seq !== requestSeq.current || !focusedRef.current) return; // left the field or typed again
        setSuggestions(suggestions);
        setIsOpen(true);
      } catch (error) {
        if (seq !== requestSeq.current) return;
        console.error('Autocomplete error:', error);
        setSuggestions([]);
        if (!focusedRef.current) return;
        setIsBusy(true);
        setIsOpen(true);
      } finally {
        if (seq === requestSeq.current) setIsLoading(false);
      }
    }, TYPING_PAUSE_MS);

    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
    };
  }, [value, isFocused]);

  const handleSelectSuggestion = (suggestion: AddressSuggestion) => {
    requestSeq.current += 1;
    typedRef.current = false; // the value change from the parent's fill must not re-open the list
    onSuggestionSelected?.(suggestion);
    setSuggestions([]);
    setIsOpen(false);
  };

  return (
    <div className="relative" ref={suggestionsRef}>
      <input
        id={id}
        name={name}
        type="text"
        value={value}
        onChange={(e) => { typedRef.current = true; onChange(e); }}
        onFocus={() => { focusedRef.current = true; setIsFocused(true); }}
        onBlur={() => { focusedRef.current = false; setIsFocused(false); setIsOpen(false); }}
        onKeyDown={(e) => { if (e.key === 'Escape') setIsOpen(false); }}
        placeholder={placeholder}
        required={required}
        disabled={disabled}
        className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-amber-500 focus:border-transparent disabled:bg-warm-100 dark:disabled:bg-gray-700"
        autoComplete="off"
      />

      {isLoading && (
        <div className="absolute right-3 top-1/2 transform -translate-y-1/2">
          <div className="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
        </div>
      )}

      {isOpen && suggestions.length > 0 && (
        <div role="listbox" className="absolute top-full left-0 right-0 mt-1 bg-white dark:bg-gray-800 border border-warm-300 dark:border-gray-700 rounded-lg shadow-lg z-40">
          {suggestions.map((suggestion, idx) => (
            <button
              key={idx}
              type="button"
              role="option"
              aria-selected={false}
              // Keep focus in the input so blur does not close the list before the click lands.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleSelectSuggestion(suggestion)}
              className="w-full text-left px-4 py-3 hover:bg-warm-50 dark:hover:bg-gray-700 border-b border-warm-100 dark:border-gray-700 last:border-b-0 transition"
            >
              <div className="font-medium text-sm text-warm-900 dark:text-warm-100">{suggestion.displayName.split(',')[0]}</div>
              <div className="text-xs text-warm-600 dark:text-warm-400 truncate">
                {suggestion.displayName.split(',').slice(1).join(',').trim()}
              </div>
            </button>
          ))}
        </div>
      )}

      {isOpen && isFocused && !isLoading && suggestions.length === 0 && (
        <div className="absolute top-full left-0 right-0 mt-1 bg-white dark:bg-gray-800 border border-warm-300 dark:border-gray-700 rounded-lg shadow-lg z-40">
          <div role="status" className="px-4 py-3 text-sm text-warm-600 dark:text-warm-400">
            {isBusy
              ? 'Address suggestions are busy right now. You can type the address yourself.'
              : 'No addresses found. Try a different search.'}
          </div>
        </div>
      )}
    </div>
  );
};

export default AddressAutocomplete;
