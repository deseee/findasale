/**
 * The results of a photo search. They are personal, like every list that opens items early for a pass or a rank, but
 * react-query doesn't hold them. So they go when someone else is here: another person, or nobody, in this tab or because
 * another tab signed out.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { onForgetAnswers } from '../lib/sessionAnswers';

export function usePhotoResults<T>(personId: string | null, sessionLoading: boolean) {
  const [results, setResults] = useState<T | null>(null);
  const [turn, setTurn] = useState(0); // goes up with every change of person
  const turnNow = useRef(0);
  const forget = useCallback(() => {
    turnNow.current += 1;
    setTurn(turnNow.current);
    setResults(null);
  }, []);
  useEffect(() => onForgetAnswers(forget), [forget]);

  const known = useRef<string | null | undefined>(undefined); // undefined until the session is known
  useEffect(() => {
    if (sessionLoading) return;
    if (known.current !== undefined && known.current !== personId) forget();
    known.current = personId;
  }, [sessionLoading, personId, forget]);

  /** Hand this to the photo button. An answer still on its way when the person changed is not shown to the next one. */
  const show = useCallback((found: T) => {
    if (turn === turnNow.current) setResults(found);
  }, [turn]);

  const clear = useCallback(() => setResults(null), []);

  return { results, show, clear };
}
