/**
 * For a list that is asked for again while an earlier answer is still on its way: only the answer to the newest
 * request counts, whatever order they come in. Pure module: no React state, no side effects.
 *
 *   const nextRequest = useRef(newestRequest()).current;
 *   const isNewest = nextRequest();     // before asking
 *   if (!isNewest()) return;            // after the answer
 */
export function newestRequest(): () => () => boolean {
  let newest = 0;
  return () => {
    const mine = ++newest;
    return () => mine === newest;
  };
}
