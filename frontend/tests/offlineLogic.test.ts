import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyLocalScorePatch,
  classifySyncError,
  countCachedScoresByScope,
  enqueueOfflineAction,
  extractScoreIdFromCacheUrl,
  filterCachedScores,
  formatBytesHuman,
  formatDurationHuman,
  invertVisibleScoreSelection,
  mergeScoreSnapshot,
  pruneSelectedScoreIds,
  removeScoreFromSnapshot,
  toggleSelectedScoreId,
} from '../src/core/offlineLogic.ts';
import type { OfflineSyncItem, Score } from '../src/core/types.ts';

function makeScore(overrides: Partial<Score> & { id: number; title: string }): Score {
  return {
    composer: 'Beethoven',
    tags: ['classical'],
    key_signature: 'Am',
    difficulty: 'intermediate',
    page_count: 3,
    has_alignment_track: true,
    omr_status: 'ready',
    omr_message: '',
    visibility: 'public',
    uploaded_by: 1,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    in_my_library: false,
    preferred_turn_mode: 'half',
    last_page: 1,
    pdf_url: `/api/scores/${overrides.id}/pdf`,
    align_pack_url: `/api/scores/${overrides.id}/align-pack`,
    ...overrides,
  };
}

test('extractScoreIdFromCacheUrl handles canonical and query-string URLs', () => {
  assert.equal(extractScoreIdFromCacheUrl('/api/scores/12/pdf', 'pdf'), 12);
  assert.equal(
    extractScoreIdFromCacheUrl('https://fnos.tail.ts.net:8443/api/scores/42/align-pack?v=2026-12', 'align-pack'),
    42
  );
  assert.equal(
    extractScoreIdFromCacheUrl('http://127.0.0.1:8088/api/scores/7/layout?v=2#top', 'layout'),
    7
  );
  assert.equal(extractScoreIdFromCacheUrl('/api/scores/0/pdf', 'pdf'), null);
  assert.equal(extractScoreIdFromCacheUrl('/api/scores/abc/pdf', 'pdf'), null);
  assert.equal(extractScoreIdFromCacheUrl('/api/scores/12/pdf', 'layout'), null);
  assert.equal(extractScoreIdFromCacheUrl('/api/scores/12/pdf/extra', 'pdf'), null);
});

test('mergeScoreSnapshot handles mine, public, all, and search queries', () => {
  const s1 = makeScore({ id: 1, title: 'Fur Elise', in_my_library: true, updated_at: '2026-12-01T00:00:00Z' });
  const s2 = makeScore({ id: 2, title: 'Private Piece', visibility: 'private', in_my_library: true, updated_at: '2026-12-02T00:00:00Z' });
  const s3 = makeScore({ id: 3, title: 'Public Only', visibility: 'public', in_my_library: false, updated_at: '2026-12-03T00:00:00Z' });

  // Search query upserts without dropping existing entries
  const searched = mergeScoreSnapshot([s1, s2], [s3], { scope: 'public', query: 'Public' });
  assert.deepEqual(searched.map((s) => s.id), [3, 2, 1]);

  // mine scope drops private scores removed from mine, marks public scores as in_my_library: false
  const mineMerged = mergeScoreSnapshot([s1, s2, s3], [s1], { scope: 'mine', query: '' });
  assert.equal(mineMerged.some((s) => s.id === 2), false);
  const s3After = mineMerged.find((s) => s.id === 3);
  assert.equal(s3After?.in_my_library, false);

  // public scope replaces public list while preserving private in_my_library scores
  const pubUpdated = makeScore({ id: 4, title: 'BWV 846', visibility: 'public', updated_at: '2026-12-04T00:00:00Z' });
  const pubMerged = mergeScoreSnapshot([s1, s2, s3], [pubUpdated], { scope: 'public', query: '' });
  assert.deepEqual(pubMerged.map((s) => s.id), [4, 2]);

  // all scope replaces full snapshot
  const allMerged = mergeScoreSnapshot([s1, s2], [s3], { scope: 'all', query: '' });
  assert.deepEqual(allMerged.map((s) => s.id), [3]);
});

test('filterCachedScores filters scopes and matches title, composer, and tags', () => {
  const s1 = makeScore({ id: 1, title: 'Fur Elise', composer: 'Beethoven', tags: ['romantic', 'Mutopia'], in_my_library: true });
  const s2 = makeScore({ id: 2, title: 'Prelude in C', composer: 'Bach', tags: ['baroque'], visibility: 'private', in_my_library: true });
  const s3 = makeScore({ id: 3, title: 'Nocturne Op.9', composer: 'Chopin', tags: ['ballad'], visibility: 'public', in_my_library: false });

  assert.deepEqual(
    filterCachedScores([s1, s2, s3], { scope: 'mine', query: '', isAuthenticated: false }),
    []
  );
  assert.deepEqual(
    filterCachedScores([s1, s2, s3], { scope: 'mine', query: 'bach', isAuthenticated: true }).map((s) => s.id),
    [2]
  );
  assert.deepEqual(
    filterCachedScores([s1, s2, s3], { scope: 'public', query: 'mutopia', isAuthenticated: false }).map((s) => s.id),
    [1]
  );
  assert.deepEqual(
    filterCachedScores([s1, s2, s3], { scope: 'all', query: 'NOCTURNE', isAuthenticated: true }).map((s) => s.id),
    [3]
  );
});

test('applyLocalScorePatch and removeScoreFromSnapshot update cleanly without mutation', () => {
  const s1 = makeScore({ id: 1, title: 'A', last_page: 1, preferred_turn_mode: 'half' });
  const s2 = makeScore({ id: 2, title: 'B', last_page: 2, preferred_turn_mode: 'single' });

  const patched = applyLocalScorePatch([s1, s2], 1, { last_page: 4 });
  assert.equal(patched[0].last_page, 4);
  assert.equal(patched[0].preferred_turn_mode, 'half');
  assert.equal(s1.last_page, 1);

  const removed = removeScoreFromSnapshot(patched, 1);
  assert.deepEqual(removed.map((s) => s.id), [2]);
});

test('enqueueOfflineAction coalesces library_pref and evicts oldest sessions first', () => {
  let queue: OfflineSyncItem[] = [];
  queue = enqueueOfflineAction(queue, {
    id: 'p1',
    kind: 'library_pref',
    score_id: 1,
    patch: { last_page: 2, preferred_turn_mode: 'spread' },
    queuedAt: 100,
  });
  queue = enqueueOfflineAction(queue, {
    id: 'p2',
    kind: 'library_pref',
    score_id: 1,
    patch: { last_page: 5, preferred_turn_mode: undefined },
    queuedAt: 200,
  });
  assert.equal(queue.length, 1);
  assert.equal(queue[0].kind, 'library_pref');
  assert.deepEqual(queue[0].patch, { last_page: 5, preferred_turn_mode: 'spread' });
  assert.equal(queue[0].queuedAt, 200);

  // Fill with practice sessions and verify oldest practice_session is evicted while keeping library_pref
  queue = enqueueOfflineAction(
    queue,
    {
      id: 's1',
      kind: 'practice_session',
      payload: { score_id: 1, duration_seconds: 10, alignment_events: [] },
      queuedAt: 300,
    },
    3
  );
  queue = enqueueOfflineAction(
    queue,
    {
      id: 's2',
      kind: 'practice_session',
      payload: { score_id: 1, duration_seconds: 20, alignment_events: [] },
      queuedAt: 400,
    },
    3
  );
  queue = enqueueOfflineAction(
    queue,
    {
      id: 's3',
      kind: 'practice_session',
      payload: { score_id: 1, duration_seconds: 30, alignment_events: [] },
      queuedAt: 500,
    },
    3
  );
  assert.equal(queue.length, 3);
  assert.equal(queue[0].id, 'p1');
  assert.equal(queue[1].id, 's2');
  assert.equal(queue[2].id, 's3');
});

test('classifySyncError and formatBytesHuman cover edge cases', () => {
  assert.equal(classifySyncError(0, true), 'pause_network');
  assert.equal(classifySyncError(502, false), 'pause_network');
  assert.equal(classifySyncError(401, false), 'pause_auth');
  assert.equal(classifySyncError(404, false), 'drop');
  assert.equal(classifySyncError(400, false), 'drop');

  assert.equal(formatBytesHuman(0), '0 B');
  assert.equal(formatBytesHuman(512), '512 B');
  assert.equal(formatBytesHuman(1536), '1.5 KB');
  assert.equal(formatBytesHuman(4.2 * 1024 * 1024), '4.2 MB');
  assert.equal(formatBytesHuman(1.25 * 1024 * 1024 * 1024), '1.25 GB');
});

test('batch selection helpers prune, toggle, and invert visible scores cleanly', () => {
  const visible = [
    makeScore({ id: 10, title: 'One' }),
    makeScore({ id: 20, title: 'Two' }),
    makeScore({ id: 30, title: 'Three' }),
  ];

  // Prune removes invisible IDs and deduplicates while preserving order
  assert.deepEqual(pruneSelectedScoreIds([20, 99, 10, 20, 5], visible), [20, 10]);

  // Toggle adds and removes without mutating input array
  const base = [10];
  const added = toggleSelectedScoreId(base, 30);
  assert.deepEqual(base, [10]);
  assert.deepEqual(added, [10, 30]);
  assert.deepEqual(toggleSelectedScoreId(added, 10), [30]);

  // Invert selects visible scores not currently selected
  assert.deepEqual(invertVisibleScoreSelection([20], visible), [10, 30]);
  assert.deepEqual(invertVisibleScoreSelection([10, 20, 30], visible), []);
  assert.deepEqual(invertVisibleScoreSelection([99], visible), [10, 20, 30]);
});

test('countCachedScoresByScope respects auth state and search query', () => {
  const cached = [
    makeScore({ id: 1, title: 'Fur Elise', composer: 'Beethoven', visibility: 'public', in_my_library: true }),
    makeScore({ id: 2, title: 'Prelude in C', composer: 'Bach', visibility: 'private', in_my_library: true }),
    makeScore({ id: 3, title: 'Nocturne Op.9', composer: 'Chopin', visibility: 'public', in_my_library: false }),
  ];

  assert.deepEqual(countCachedScoresByScope(cached, { query: '', isAuthenticated: true }), {
    mine: 2,
    public: 2,
  });
  assert.deepEqual(countCachedScoresByScope(cached, { query: '', isAuthenticated: false }), {
    mine: 0,
    public: 2,
  });
  assert.deepEqual(countCachedScoresByScope(cached, { query: 'bach', isAuthenticated: true }), {
    mine: 1,
    public: 0,
  });
  assert.deepEqual(countCachedScoresByScope(cached, { query: 'chopin', isAuthenticated: true }), {
    mine: 0,
    public: 1,
  });
});

test('formatDurationHuman formats seconds, minutes, and hours cleanly', () => {
  assert.equal(formatDurationHuman(0), '0秒');
  assert.equal(formatDurationHuman(-5), '0秒');
  assert.equal(formatDurationHuman(45), '45秒');
  assert.equal(formatDurationHuman(120), '2分钟');
  assert.equal(formatDurationHuman(192), '3分12秒');
  assert.equal(formatDurationHuman(3600), '1小时');
  assert.equal(formatDurationHuman(5100), '1小时25分');
});


