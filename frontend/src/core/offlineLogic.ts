import { OfflineLibraryPrefPatch, OfflineSyncItem, Score, ScoreCounts } from './types';

function sortScoresDesc(scores: Score[]): Score[] {
  return [...scores].sort((a, b) => {
    const ta = a.updated_at ? Date.parse(a.updated_at) : 0;
    const tb = b.updated_at ? Date.parse(b.updated_at) : 0;
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return tb - ta;
    }
    return b.id - a.id;
  });
}

export function extractScoreIdFromCacheUrl(
  url: string,
  kind: 'pdf' | 'align-pack' | 'layout'
): number | null {
  if (!url) return null;
  let pathname = url;
  const hashIdx = pathname.indexOf('#');
  if (hashIdx >= 0) pathname = pathname.slice(0, hashIdx);
  const queryIdx = pathname.indexOf('?');
  if (queryIdx >= 0) pathname = pathname.slice(0, queryIdx);
  const schemeIdx = pathname.indexOf('://');
  if (schemeIdx >= 0) {
    const slashIdx = pathname.indexOf('/', schemeIdx + 3);
    pathname = slashIdx >= 0 ? pathname.slice(slashIdx) : '/';
  }
  const re = new RegExp(`^/api/scores/(\\d+)/${kind}$`);
  const match = re.exec(pathname);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function mergeScoreSnapshot(
  existing: Score[],
  incoming: Score[],
  opts: { scope: 'mine' | 'public' | 'all'; query: string }
): Score[] {
  if (opts.query.trim() !== '') {
    const map = new Map<number, Score>();
    for (const s of existing) map.set(s.id, s);
    for (const s of incoming) map.set(s.id, s);
    return sortScoresDesc(Array.from(map.values()));
  }

  if (opts.scope === 'all') {
    return sortScoresDesc(incoming);
  }

  const incomingIds = new Set(incoming.map((s) => s.id));
  const map = new Map<number, Score>();

  if (opts.scope === 'mine') {
    for (const s of existing) {
      if (!incomingIds.has(s.id)) {
        if (s.visibility === 'public') {
          map.set(s.id, { ...s, in_my_library: false });
        }
        // drop private items no longer in mine
      }
    }
    for (const s of incoming) {
      map.set(s.id, s);
    }
    return sortScoresDesc(Array.from(map.values()));
  }

  // scope === 'public'
  for (const s of existing) {
    if (s.visibility !== 'public' && s.in_my_library) {
      map.set(s.id, s);
    }
  }
  for (const s of incoming) {
    map.set(s.id, s);
  }
  return sortScoresDesc(Array.from(map.values()));
}

export function applyLocalScorePatch(
  scores: Score[],
  scoreId: number,
  patch: OfflineLibraryPrefPatch
): Score[] {
  return scores.map((s) => {
    if (s.id !== scoreId) return s;
    return {
      ...s,
      ...(patch.last_page !== undefined ? { last_page: patch.last_page } : {}),
      ...(patch.preferred_turn_mode !== undefined
        ? { preferred_turn_mode: patch.preferred_turn_mode }
        : {}),
    };
  });
}

export function removeScoreFromSnapshot(scores: Score[], scoreId: number): Score[] {
  return scores.filter((s) => s.id !== scoreId);
}

export function filterCachedScores(
  scores: Score[],
  opts: { scope: 'mine' | 'public' | 'all'; query: string; isAuthenticated: boolean }
): Score[] {
  if (!opts.isAuthenticated && opts.scope === 'mine') {
    return [];
  }

  let filtered = scores;
  if (opts.scope === 'mine') {
    filtered = scores.filter((s) => s.in_my_library);
  } else if (opts.scope === 'public') {
    filtered = scores.filter((s) => s.visibility === 'public');
  } else if (!opts.isAuthenticated) {
    filtered = scores.filter((s) => s.visibility === 'public');
  }

  const q = opts.query.trim().toLowerCase();
  if (q) {
    filtered = filtered.filter((s) => {
      const title = (s.title || '').toLowerCase();
      const composer = (s.composer || '').toLowerCase();
      const tagsText = (s.tags || []).join(' ').toLowerCase();
      return title.includes(q) || composer.includes(q) || tagsText.includes(q);
    });
  }

  return sortScoresDesc(filtered);
}

export function enqueueOfflineAction(
  queue: OfflineSyncItem[],
  action: OfflineSyncItem,
  maxItems = 60
): OfflineSyncItem[] {
  if (action.kind === 'library_pref') {
    const cleanPatch: OfflineLibraryPrefPatch = {};
    if (action.patch.last_page !== undefined) {
      cleanPatch.last_page = action.patch.last_page;
    }
    if (action.patch.preferred_turn_mode !== undefined) {
      cleanPatch.preferred_turn_mode = action.patch.preferred_turn_mode;
    }

    const idx = queue.findIndex(
      (item) => item.kind === 'library_pref' && item.score_id === action.score_id
    );
    if (idx >= 0) {
      const next = [...queue];
      const prev = next[idx] as Extract<OfflineSyncItem, { kind: 'library_pref' }>;
      next[idx] = {
        ...prev,
        patch: { ...prev.patch, ...cleanPatch },
        queuedAt: action.queuedAt,
      };
      return next;
    }

    const next = [...queue, { ...action, patch: cleanPatch }];
    return trimQueue(next, maxItems);
  }

  const next = [...queue, action];
  return trimQueue(next, maxItems);
}

function trimQueue(queue: OfflineSyncItem[], maxItems: number): OfflineSyncItem[] {
  if (queue.length <= maxItems) return queue;
  const result = [...queue];
  // Evict oldest practice_session items first while retaining library_pref items
  while (result.length > maxItems) {
    const sessionIdx = result.findIndex((item) => item.kind === 'practice_session');
    if (sessionIdx >= 0) {
      result.splice(sessionIdx, 1);
    } else {
      result.shift();
    }
  }
  return result;
}

export function classifySyncError(
  status: number,
  isNetworkError: boolean
): 'pause_network' | 'pause_auth' | 'drop' {
  if (isNetworkError || status === 0 || status >= 500) {
    return 'pause_network';
  }
  if (status === 401) {
    return 'pause_auth';
  }
  return 'drop';
}

export function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function formatDurationHuman(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0秒';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`;
  }
  if (mins > 0) {
    return secs > 0 ? `${mins}分${secs}秒` : `${mins}分钟`;
  }
  return `${secs}秒`;
}

export function pruneSelectedScoreIds(
  selectedIds: number[],
  visibleScores: Pick<Score, 'id'>[]
): number[] {
  const visibleSet = new Set(visibleScores.map((s) => s.id));
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of selectedIds) {
    if (visibleSet.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function toggleSelectedScoreId(selectedIds: number[], scoreId: number): number[] {
  if (selectedIds.includes(scoreId)) {
    return selectedIds.filter((id) => id !== scoreId);
  }
  return [...selectedIds, scoreId];
}

export function invertVisibleScoreSelection(
  selectedIds: number[],
  visibleScores: Pick<Score, 'id'>[]
): number[] {
  const selectedSet = new Set(selectedIds);
  const out: number[] = [];
  for (const score of visibleScores) {
    if (!selectedSet.has(score.id)) {
      out.push(score.id);
    }
  }
  return out;
}

export function countCachedScoresByScope(
  cachedScores: Score[],
  options: { query: string; isAuthenticated: boolean }
): ScoreCounts {
  return {
    mine: options.isAuthenticated
      ? filterCachedScores(cachedScores, {
          scope: 'mine',
          query: options.query,
          isAuthenticated: true,
        }).length
      : 0,
    public: filterCachedScores(cachedScores, {
      scope: 'public',
      query: options.query,
      isAuthenticated: options.isAuthenticated,
    }).length,
  };
}

