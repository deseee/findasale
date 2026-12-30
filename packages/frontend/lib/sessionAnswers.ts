/**
 * The answers react-query keeps belong to whoever was signed in when they were asked for: a pass or a rank opens items
 * early, and most keys don't say whose answer it is. So every change of person empties the store.
 */
import { notifyManager, type QueryClient } from '@tanstack/react-query';

/** What a page keeps beside the store, such as the results of a photo search. */
const alsoForget = new Set<() => void>();

/** Runs `forget` each time the answers are forgotten: at sign-in, sign-out and a session that ended, in another tab too. */
export function onForgetAnswers(forget: () => void): () => void {
  alsoForget.add(forget);
  return () => void alsoForget.delete(forget);
}

/**
 * Forget every answer and stop every request on its way. What a page has on screen goes back to how that page opened
 * (its loading state, or the public list it was served with). Call this before the new person is set.
 */
export function forgetAnswers(client: QueryClient): void {
  alsoForget.forEach((forget) => forget());
  const cache = client.getQueryCache();
  notifyManager.batch(() => {
    for (const query of cache.getAll()) {
      if (query.getObserversCount() > 0) query.reset();
      else cache.remove(query);
    }
  });
}

/**
 * Ask again for what is on screen and has not been asked since `since`. Call this once the page has been drawn for the
 * new person: keys that name the person have started their own request by then, so nothing loads twice.
 */
export function askAgain(client: QueryClient, since: number): Promise<void> {
  return client.refetchQueries({
    type: 'active',
    predicate: ({ state }) => state.fetchStatus === 'idle' && state.status !== 'error' && state.dataUpdatedAt < since,
  });
}

/** Item and sale pages open before the session is back. Seen as a visitor, an early item is missing: look again. */
export function lookAgainAsMember(client: QueryClient): void {
  void client.invalidateQueries({ queryKey: ['item'] });
  void client.invalidateQueries({ queryKey: ['sale'] });
}
