import { useEffect, useState } from "react";
import type { SuggestResponse } from "@karaoke/shared";

const MIN_CHARS = 2;
const DEBOUNCE_MS = 300; // phones type fast and many ask for the same starts: wait a little longer
const SHOWN = 6;

/**
 * Autocomplete answers for what is being typed. `open` is false once a search was submitted or the
 * list was dismissed. Leaving a query aborts its request, so a late answer can't reopen the list.
 */
export function useSuggestions(q: string, open: boolean) {
  const [suggestions, setSuggestions] = useState<string[]>([]);
  useEffect(() => {
    if (!open || q.trim().length < MIN_CHARS) {
      setSuggestions([]);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/suggest?q=${encodeURIComponent(q)}`, { signal: ctrl.signal })
        .then((r): Promise<SuggestResponse> => r.json())
        .then((d) => setSuggestions((d.suggestions ?? []).slice(0, SHOWN)))
        .catch(() => {});
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q, open]);
  return [suggestions, setSuggestions] as const;
}
