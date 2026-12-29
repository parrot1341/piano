import {
  applyLocalScorePatch,
  enqueueOfflineAction,
  mergeScoreSnapshot,
  removeScoreFromSnapshot,
} from '../core/offlineLogic';
import {
  AlignmentEvent,
  OfflineLibraryPrefPatch,
  OfflineSyncItem,
  Score,
  User,
} from '../core/types';

const USER_KEY = 'piano_cached_user_v1';
const SCORES_KEY = 'piano_offline_scores_v1';
const QUEUE_KEY = 'piano_offline_queue_v1';

function readJson<T>(key: string, fallback: T): T {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore quota or private-mode errors
  }
}

function removeKey(key: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function makeQueueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function loadCachedUser(): User | null {
  const user = readJson<User | null>(USER_KEY, null);
  if (!user || typeof user.id !== 'number' || typeof user.username !== 'string') {
    return null;
  }
  return user;
}

export function saveCachedUser(user: User | null): void {
  if (!user) {
    removeKey(USER_KEY);
    return;
  }
  writeJson(USER_KEY, user);
}

export function loadCachedScores(): Score[] {
  const data = readJson<unknown>(SCORES_KEY, []);
  return Array.isArray(data) ? (data as Score[]) : [];
}

export function saveCachedScores(scores: Score[]): void {
  writeJson(SCORES_KEY, scores);
}

export function mergeAndSaveScores(
  incoming: Score[],
  opts: { scope: 'mine' | 'public' | 'all'; query: string }
): Score[] {
  const merged = mergeScoreSnapshot(loadCachedScores(), incoming, opts);
  saveCachedScores(merged);
  return merged;
}

export function upsertCachedScore(score: Score): void {
  const existing = loadCachedScores();
  const idx = existing.findIndex((s) => s.id === score.id);
  if (idx >= 0) {
    const next = [...existing];
    next[idx] = score;
    saveCachedScores(next);
  } else {
    saveCachedScores([score, ...existing]);
  }
}

export function patchCachedScorePref(
  scoreId: number,
  patch: OfflineLibraryPrefPatch
): Score[] {
  const updated = applyLocalScorePatch(loadCachedScores(), scoreId, patch);
  saveCachedScores(updated);
  return updated;
}

export function deleteCachedScore(scoreId: number): Score[] {
  const updated = removeScoreFromSnapshot(loadCachedScores(), scoreId);
  saveCachedScores(updated);
  return updated;
}

export function loadOfflineQueue(): OfflineSyncItem[] {
  const data = readJson<unknown>(QUEUE_KEY, []);
  return Array.isArray(data) ? (data as OfflineSyncItem[]) : [];
}

export function saveOfflineQueue(queue: OfflineSyncItem[]): void {
  writeJson(QUEUE_KEY, queue);
}

export function queueLibraryPref(
  scoreId: number,
  patch: OfflineLibraryPrefPatch
): OfflineSyncItem[] {
  const item: OfflineSyncItem = {
    id: makeQueueId('pref'),
    kind: 'library_pref',
    score_id: scoreId,
    patch,
    queuedAt: Date.now(),
  };
  const next = enqueueOfflineAction(loadOfflineQueue(), item);
  saveOfflineQueue(next);
  return next;
}

export function queuePracticeSession(payload: {
  score_id: number;
  duration_seconds: number;
  alignment_events: AlignmentEvent[];
  metrics_json?: Record<string, unknown>;
}): OfflineSyncItem[] {
  const item: OfflineSyncItem = {
    id: makeQueueId('sess'),
    kind: 'practice_session',
    payload,
    queuedAt: Date.now(),
  };
  const next = enqueueOfflineAction(loadOfflineQueue(), item);
  saveOfflineQueue(next);
  return next;
}

export function clearUserOfflineData(): void {
  removeKey(USER_KEY);
  removeKey(QUEUE_KEY);
  const pruned = loadCachedScores()
    .filter((s) => s.visibility === 'public')
    .map((s) => ({ ...s, in_my_library: false }));
  saveCachedScores(pruned);
}
