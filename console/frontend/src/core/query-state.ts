import { useMemo } from 'react';
import { updateConsoleQuery, useConsoleLocation } from './navigation';

export function useQueryState() {
  const { search } = useConsoleLocation();
  const query = useMemo(() => new URLSearchParams(search), [search]);
  return { query, setQuery: updateConsoleQuery };
}
