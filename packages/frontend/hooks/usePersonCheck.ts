/**
 * "There may be a person in this photo": watches the photos an organizer adds and holds the ones worth a
 * second look. Nothing here is awaited by an upload; see lib/personCheck/decision.ts for the rules.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { personChecker } from '../lib/personCheck/browser';
import { emptyNotices, personNotices } from '../lib/personCheck/decision';

export interface PersonCheck {
  /** The photo being asked about, or null. */
  notice: { key: string; previewUrl: string } | null;
  /** How many photos are waiting for an answer, this one included. */
  waiting: number;
  /** True for a few seconds after "Keep it" was chosen twice in a row and the check stopped asking. */
  wentQuiet: boolean;
  /** Looks at a photo in the background. `key` is how the caller knows the photo later. */
  check: (key: string, photo: Blob, opts?: { cropped?: boolean }) => void;
  keep: () => void;
  /** The organizer is taking this photo again; the caller removes the photo itself. */
  retake: (key: string) => void;
  /** The photo is gone for another reason. */
  forget: (key: string) => void;
  /** The camera opened: get the model ready and start asking again. */
  startSession: () => void;
}

export function usePersonCheck(): PersonCheck {
  const [state, dispatch] = useReducer(personNotices, emptyNotices);
  const latest = useRef(state);
  latest.current = state;
  // The notice has its own preview, because the photo's own one is dropped when the camera closes.
  const previews = useRef(new Map<string, string>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      previews.current.forEach((url) => URL.revokeObjectURL(url));
      previews.current.clear();
    };
  }, []);

  // Drop previews nobody is being asked about any more.
  useEffect(() => {
    previews.current.forEach((url, key) => {
      if (state.waiting.includes(key)) return;
      URL.revokeObjectURL(url);
      previews.current.delete(key);
    });
  }, [state.waiting]);

  const check = useCallback((key: string, photo: Blob, opts?: { cropped?: boolean }) => {
    if (latest.current.quiet) return;
    personChecker()
      .check(photo, !!opts?.cropped)
      .then((person) => {
        if (!person || !mounted.current || latest.current.quiet || latest.current.settled.includes(key)) return;
        if (!previews.current.has(key)) previews.current.set(key, URL.createObjectURL(photo));
        dispatch({ type: 'found', key });
      });
  }, []);

  // Said once, then out of the way; it needs no answer.
  const [wentQuiet, setWentQuiet] = useState(false);
  useEffect(() => {
    setWentQuiet(state.quiet);
    if (!state.quiet) return;
    const timer = setTimeout(() => setWentQuiet(false), 6000);
    return () => clearTimeout(timer);
  }, [state.quiet]);

  const current = state.waiting[0];
  const keep = useCallback(() => {
    if (current) dispatch({ type: 'keep', key: current });
  }, [current]);
  const retake = useCallback((key: string) => dispatch({ type: 'retake', key }), []);
  const forget = useCallback((key: string) => dispatch({ type: 'forget', key }), []);
  const startSession = useCallback(() => {
    dispatch({ type: 'newSession' });
    personChecker().warm();
  }, []);

  const previewUrl = current ? previews.current.get(current) : undefined;
  return useMemo(
    () => ({
      notice: current && previewUrl ? { key: current, previewUrl } : null,
      waiting: state.waiting.length,
      wentQuiet,
      check,
      keep,
      retake,
      forget,
      startSession,
    }),
    [current, previewUrl, state.waiting.length, wentQuiet, check, keep, retake, forget, startSession]
  );
}
