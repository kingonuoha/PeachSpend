import { useCallback, useEffect, useRef, useState } from 'react';
import { databaseService } from '../services/DatabaseService';
import { normalizeRecapQuery, RecapDataService } from '../data/RecapDataService';
import type { SpendingRecapCadence, SpendingRecapQuery, SpendingRecapRead } from '../data/RecapContracts';

export interface RecapCategoryMeta {
  title: string;
  iconName: string;
}

// Module singleton mirrors the other data repositories: the screen consumes the
// Data and AI service plus the public category boundary, never SQL.
const recapDataService = new RecapDataService(databaseService);

// Phase 21 M2 (Issue 1). The recap hook now accepts the same eight duration query
// as Insights instead of a two value cadence. The legacy `'weekly' | 'monthly'`
// string is still accepted, because routes that were written before Phase 21 pass
// it in the query string and must keep working.
export type SpendingRecapHookQuery = SpendingRecapCadence | SpendingRecapQuery;

// `loading` is derived from comparing this key rather than by setting a flag from
// inside the mount effect, so the first render does not cascade a second one before
// the first read even starts.
function queryKey(timeframe: string, customStart?: number, customEnd?: number): string {
  return `${timeframe}|${customStart ?? ''}|${customEnd ?? ''}`;
}

export function useSpendingRecap(query: SpendingRecapHookQuery) {
  const { timeframe, customStart, customEnd } = normalizeRecapQuery(query);
  const activeKey = queryKey(timeframe, customStart, customEnd);

  const [read, setRead] = useState<SpendingRecapRead | null>(null);
  const [categoryMeta, setCategoryMeta] = useState<Record<string, RecapCategoryMeta>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    // getRecap resolves its own offline/failure read instead of throwing, so no
    // catch is needed here; a resolved state is always rendered honestly.
    const [nextRead, categories] = await Promise.all([
      recapDataService.getRecap({ timeframe, customStart, customEnd }),
      databaseService.getCategories(),
    ]);
    if (id !== requestId.current) return;
    const meta: Record<string, RecapCategoryMeta> = {};
    for (const category of categories) {
      meta[category.id] = { title: category.title, iconName: category.icon_name };
    }
    setRead(nextRead);
    setCategoryMeta(meta);
    setLoadedKey(activeKey);
    setRefreshing(false);
  }, [timeframe, customStart, customEnd, activeKey]);

  useEffect(() => {
    void load();
  }, [load]);

  // A retry re-reads without hiding the recap already on screen, so it only moves
  // the refresh flag; `loading` stays settled because the query did not change.
  const retry = useCallback(() => {
    setRefreshing(true);
    void load();
  }, [load]);

  return { read, categoryMeta, loading: loadedKey !== activeKey, refreshing, retry };
}
