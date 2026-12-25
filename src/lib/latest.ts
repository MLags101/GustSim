import { useEffect, useRef } from 'react';

/** Guards against answers that arrive out of order: `begin()` starts a request and returns a check
 *  that is true only while no newer request started and nothing it depends on changed. */
export function latestOnly() {
  let current = 0;
  return { begin: () => { const own = ++current; return () => own === current; }, cancel: () => { current++; } };
}

/** `latestOnly` for a component; a change of `scope` (such as the model) or leaving the page also
 *  makes running requests stale. */
export function useLatest(scope: unknown) {
  const ref = useRef<ReturnType<typeof latestOnly> | null>(null);
  ref.current ??= latestOnly();
  const guard = ref.current;
  useEffect(() => () => guard.cancel(), [guard, scope]);
  return guard;
}
