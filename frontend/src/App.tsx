import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Gauge,
  Library,
  Mic,
  MicOff,
  PanelTop,
  ScanLine,
  SlidersHorizontal,
  Square,
  Timer,
  WifiOff,
} from 'lucide-react';
import {
  ApiError,
  api,
  getStoredToken,
  isNetworkLikeError,
  setStoredToken,
} from './api/client';
import { AlignCalibratorModal } from './components/AlignCalibratorModal';
import { AudioLabModal } from './components/AudioLabModal';
import { BatchImportModal } from './components/BatchImportModal';
import { BookSplitterModal } from './components/BookSplitterModal';
import { LibraryDrawer } from './components/LibraryDrawer';
import { MetronomePopover } from './components/MetronomePopover';
import { ScoreViewer } from './components/ScoreViewer';
import { resolveKeyboardAction, shouldAcceptPedalTurn } from './core/keyboardControl';
import { classifySyncError, countCachedScoresByScope, filterCachedScores } from './core/offlineLogic';
import { PageTurner } from './core/pageTurner';
import { loadStoredTuningCents, saveStoredTuningCents } from './core/pitchCalibration';
import { ScoreFollower } from './core/scoreFollower';
import {
  AlignmentEvent,
  AlignmentPack,
  AudioEngineKind,
  BatchAnalyzeResponse,
  BatchCommitResponse,
  BookAnalyzeResponse,
  BookCommitResponse,
  CURRENT_LAYOUT_VERSION,
  FollowEnginePreference,
  FollowMode,
  MetronomeBeatEvent,
  MetronomeSetting,
  MicSensitivity,
  OfflineLibraryPrefPatch,
  OfflineScoreCacheInfo,
  OfflineStorageSummary,
  OverlayMode,
  PageLayout,
  PedalSpaceMode,
  Score,
  ScoreCounts,
  TurnMode,
  User,
} from './core/types';
import { computeSmartSplitRatio, resolveVisualProgress } from './core/visualProgress';
import { MicrophoneAdapter } from './platform/audio';
import { DEFAULT_METRONOME_SETTING, SmartMetronome } from './platform/metronome';
import {
  LAYOUT_CACHE_NAME,
  cacheScoreForOffline,
  getLayoutCachePath,
  getOfflineCacheMap,
  getStorageSummary,
  putJsonInRuntimeCache,
  removeScoreFromOfflineCache,
} from './platform/offlineCache';
import {
  clearUserOfflineData,
  loadCachedScores,
  loadCachedUser,
  loadOfflineQueue,
  mergeAndSaveScores,
  patchCachedScorePref,
  queueLibraryPref,
  queuePracticeSession,
  saveCachedUser,
  saveOfflineQueue,
  upsertCachedScore,
} from './platform/offlineStore';
import { releaseWakeLock, requestWakeLock } from './platform/wakeLock';

const SENSITIVITY_CYCLE: MicSensitivity[] = ['normal', 'high', 'low'];
const SENSITIVITY_LABELS: Record<MicSensitivity, string> = {
  normal: '标准',
  high: '高灵',
  low: '抗噪',
};
const SENSITIVITY_GAIN_MULT: Record<MicSensitivity, number> = {
  normal: 1.0,
  high: 2.0,
  low: 0.5,
};
const OVERLAY_STORAGE_KEY = 'piano_show_overlay';

function isIpadDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function computeMicGain(sensitivity: MicSensitivity): number {
  const deviceBase = isIpadDevice() ? 6.0 : 1.0;
  return deviceBase * SENSITIVITY_GAIN_MULT[sensitivity];
}

export default function App() {
  const [user, setUser] = useState<User | null>(() =>
    getStoredToken() ? loadCachedUser() : null
  );
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [scope, setScope] = useState<'mine' | 'public' | 'all'>(() =>
    getStoredToken() && loadCachedUser() ? 'mine' : 'public'
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [scores, setScores] = useState<Score[]>(() => {
    const initialUser = getStoredToken() ? loadCachedUser() : null;
    const initialScope = initialUser ? 'mine' : 'public';
    return filterCachedScores(loadCachedScores(), {
      scope: initialScope,
      query: '',
      isAuthenticated: Boolean(initialUser),
    });
  });
  const [scopeCounts, setScopeCounts] = useState<ScoreCounts>(() => {
    const initialUser = getStoredToken() ? loadCachedUser() : null;
    return countCachedScoresByScope(loadCachedScores(), {
      query: '',
      isAuthenticated: Boolean(initialUser),
    });
  });

  // Offline / PWA state
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );
  const [pendingSyncCount, setPendingSyncCount] = useState<number>(
    () => loadOfflineQueue().length
  );
  const [cachedScoresMap, setCachedScoresMap] = useState<
    Record<number, OfflineScoreCacheInfo>
  >({});
  const [cachingScoreId, setCachingScoreId] = useState<number | null>(null);
  const [batchCachingText, setBatchCachingText] = useState<string | null>(null);
  const [storageSummary, setStorageSummary] = useState<OfflineStorageSummary | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const [activeScore, setActiveScore] = useState<Score | null>(null);
  const [alignPack, setAlignPack] = useState<AlignmentPack | null>(null);
  const [alignLoading, setAlignLoading] = useState(false);
  const [alignError, setAlignError] = useState<string | null>(null);
  const [calibratorOpen, setCalibratorOpen] = useState(false);
  const [audioLabOpen, setAudioLabOpen] = useState(false);
  const [tuningCents, setTuningCents] = useState<number>(() => loadStoredTuningCents());
  const [bookAnalysis, setBookAnalysis] = useState<BookAnalyzeResponse | null>(null);
  const [batchAnalysis, setBatchAnalysis] = useState<BatchAnalyzeResponse | null>(null);

  // L1 + L2 visual progress overlay mode (staff / dual / off)
  const [overlayMode, setOverlayMode] = useState<OverlayMode>(() => {
    try {
      const raw = localStorage.getItem(OVERLAY_STORAGE_KEY);
      if (raw === '0' || raw === 'off') return 'off';
      if (raw === 'dual') return 'dual';
      return 'staff';
    } catch {
      return 'staff';
    }
  });
  const [layoutByPage, setLayoutByPage] = useState<Record<number, PageLayout>>({});
  const [layoutReadyForScoreId, setLayoutReadyForScoreId] = useState<number | null>(null);

  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [turnMode, setTurnMode] = useState<TurnMode>('half');
  const [preTurnNextHalf, setPreTurnNextHalf] = useState(false);

  // Audio score-following state
  const [isFollowing, setIsFollowing] = useState(false);
  const [followMode, setFollowMode] = useState<FollowMode>('energy_fallback');
  const [sensitivity, setSensitivity] = useState<MicSensitivity>('normal');
  const [audioLevel, setAudioLevel] = useState(0);
  const [rawRms, setRawRms] = useState(0);
  const [audioEngine, setAudioEngine] = useState<AudioEngineKind>('jit_mpe');
  const [followEnginePref, setFollowEnginePref] = useState<FollowEnginePreference>(() => {
    try {
      const saved = localStorage.getItem('piano_follow_engine_v1');
      if (saved === 'chroma' || saved === 'jit_mpe') return saved;
    } catch {
      // ignore storage errors
    }
    return 'jit_mpe';
  });
  const [neuralStatusLabel, setNeuralStatusLabel] = useState<string | null>(null);
  const handleChangeFollowEnginePref = (pref: FollowEnginePreference) => {
    setFollowEnginePref(pref);
    try {
      localStorage.setItem('piano_follow_engine_v1', pref);
    } catch {
      // ignore storage errors
    }
  };
  const [pageProgress, setPageProgress] = useState(0);
  const [cursorFrameFloat, setCursorFrameFloat] = useState(0);
  const [currentMeasure, setCurrentMeasure] = useState(1);
  const [confidence, setConfidence] = useState(0);
  const [isPedalHeld, setIsPedalHeld] = useState(false);
  const [followError, setFollowError] = useState<string | null>(null);

  // Built-in smart metronome & Bluetooth pedal state
  const [metronomeOpen, setMetronomeOpen] = useState(false);
  const [metronomeRunning, setMetronomeRunning] = useState(false);
  const [metronomeSetting, setMetronomeSetting] = useState<MetronomeSetting>({
    ...DEFAULT_METRONOME_SETTING,
  });
  const [metronomeBeat, setMetronomeBeat] = useState<MetronomeBeatEvent | null>(null);
  const [spaceMode, setSpaceMode] = useState<PedalSpaceMode>(() => {
    try {
      return localStorage.getItem('piano_pedal_space_mode_v1') === 'next_page'
        ? 'next_page'
        : 'toggle_follow';
    } catch {
      return 'toggle_follow';
    }
  });
  const [externalTurnFlash, setExternalTurnFlash] = useState<{
    dir: 'prev' | 'next';
    seq: number;
  } | null>(null);

  const micRef = useRef<MicrophoneAdapter | null>(null);
  const metronomeRef = useRef<SmartMetronome | null>(null);
  const metronomeSaveTimerRef = useRef<number | null>(null);
  const lastPedalTurnMsRef = useRef<number>(0);
  const turnFlashSeqRef = useRef<number>(0);
  const turnerRef = useRef<PageTurner>(new PageTurner());
  const followerRef = useRef<ScoreFollower | null>(null);
  const sessionStartRef = useRef<number | null>(null);
  const eventsBufferRef = useRef<AlignmentEvent[]>([]);
  const flushingRef = useRef(false);
  const syncNoticeTimerRef = useRef<number | null>(null);

  // Guards to avoid layout auto-save / re-fetch loops
  const serverLayoutPageCountRef = useRef<number>(0);
  const persistedLayoutScoreRef = useRef<number | null>(null);

  // Refs synced for callback closure safety
  const pageRef = useRef(currentPage);
  const totalRef = useRef(totalPages);
  const modeRef = useRef(turnMode);
  const userRef = useRef(user);
  const activeScoreRef = useRef(activeScore);
  const canEditRef = useRef(false);
  const isOfflineRef = useRef(isOffline);
  const spaceModeRef = useRef(spaceMode);
  const metronomeSettingRef = useRef(metronomeSetting);
  const metronomeRunningRef = useRef(metronomeRunning);
  const modalOpenRef = useRef(false);
  const goToPageFnRef = useRef<(page: number) => void>(() => {});
  const toggleFollowFnRef = useRef<() => void>(() => {});
  const toggleMetronomeFnRef = useRef<() => void>(() => {});

  pageRef.current = currentPage;
  totalRef.current = totalPages;
  modeRef.current = turnMode;
  userRef.current = user;
  activeScoreRef.current = activeScore;
  isOfflineRef.current = isOffline;
  spaceModeRef.current = spaceMode;
  metronomeSettingRef.current = metronomeSetting;
  metronomeRunningRef.current = metronomeRunning;
  modalOpenRef.current = Boolean(
    drawerOpen || calibratorOpen || audioLabOpen || bookAnalysis || batchAnalysis
  );

  const canEditActiveScore = Boolean(
    user && activeScore && user.role === 'admin'
  );
  canEditRef.current = canEditActiveScore;

  const showSyncNotice = useCallback((msg: string) => {
    if (syncNoticeTimerRef.current !== null) {
      window.clearTimeout(syncNoticeTimerRef.current);
    }
    setSyncNotice(msg);
    syncNoticeTimerRef.current = window.setTimeout(() => {
      setSyncNotice(null);
      syncNoticeTimerRef.current = null;
    }, 3500);
  }, []);

  const refreshOfflineCacheState = useCallback(async () => {
    const [map, summary] = await Promise.all([getOfflineCacheMap(), getStorageSummary()]);
    setCachedScoresMap(map);
    setStorageSummary(summary);
  }, []);

  const flushOfflineQueue = useCallback(async () => {
    if (flushingRef.current) return;
    const queue = loadOfflineQueue();
    if (queue.length === 0) {
      setPendingSyncCount(0);
      return;
    }
    if (!getStoredToken() || !userRef.current) return;

    flushingRef.current = true;
    let syncedCount = 0;
    const remaining = [...queue];

    try {
      while (remaining.length > 0) {
        const item = remaining[0];
        try {
          if (item.kind === 'library_pref') {
            await api.updateLibraryPref(item.score_id, item.patch);
          } else if (userRef.current?.role === 'admin') {
            remaining.shift();
            continue;
          } else {
            await api.savePracticeSession(item.payload);
          }
          remaining.shift();
          syncedCount += 1;
        } catch (err) {
          const status = err instanceof ApiError ? err.status : 0;
          const isNet = isNetworkLikeError(err);
          const action = classifySyncError(status, isNet);
          if (action === 'drop') {
            remaining.shift();
          } else if (action === 'pause_auth') {
            setStoredToken(null);
            clearUserOfflineData();
            setUser(null);
            setScope('public');
            setPendingSyncCount(0);
            return;
          } else {
            setIsOffline(true);
            break;
          }
        }
      }

      saveOfflineQueue(remaining);
      setPendingSyncCount(remaining.length);
      if (syncedCount > 0) {
        showSyncNotice(`已同步 ${syncedCount} 条离线记录`);
      }
    } finally {
      flushingRef.current = false;
    }
  }, [showSyncNotice]);

  const refreshScores = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setIsOffline(true);
      const cached = loadCachedScores();
      setScores(
        filterCachedScores(cached, {
          scope,
          query: searchQuery,
          isAuthenticated: Boolean(userRef.current),
        })
      );
      setScopeCounts(
        countCachedScoresByScope(cached, {
          query: searchQuery,
          isAuthenticated: Boolean(userRef.current),
        })
      );
      return;
    }

    try {
      const [list, counts] = await Promise.all([
        api.listScores({ scope, q: searchQuery }),
        api.getScoreCounts({ q: searchQuery }).catch(() => null),
      ]);
      setIsOffline(false);
      mergeAndSaveScores(list, { scope, query: searchQuery });
      setScores(list);
      if (counts) {
        setScopeCounts(counts);
      } else {
        const fallback = countCachedScoresByScope(loadCachedScores(), {
          query: searchQuery,
          isAuthenticated: Boolean(userRef.current),
        });
        if (scope === 'mine' || scope === 'public') {
          fallback[scope] = list.length;
        }
        setScopeCounts(fallback);
      }
      if (loadOfflineQueue().length > 0) {
        void flushOfflineQueue();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setStoredToken(null);
        clearUserOfflineData();
        setUser(null);
        setPendingSyncCount(0);
        setScope('public');
        const cached = loadCachedScores();
        setScores(
          filterCachedScores(cached, {
            scope: 'public',
            query: searchQuery,
            isAuthenticated: false,
          })
        );
        setScopeCounts(
          countCachedScoresByScope(cached, {
            query: searchQuery,
            isAuthenticated: false,
          })
        );
        return;
      }

      if (isNetworkLikeError(err)) {
        setIsOffline(true);
        const cached = loadCachedScores();
        setScores(
          filterCachedScores(cached, {
            scope,
            query: searchQuery,
            isAuthenticated: Boolean(userRef.current),
          })
        );
        setScopeCounts(
          countCachedScoresByScope(cached, {
            query: searchQuery,
            isAuthenticated: Boolean(userRef.current),
          })
        );
      } else if (scope === 'mine') {
        setScope('public');
      }
    }
  }, [scope, searchQuery, flushOfflineQueue]);

  const handleRetryOnline = useCallback(async () => {
    try {
      await api.health();
      setIsOffline(false);
      if (getStoredToken()) {
        try {
          const u = await api.me();
          setUser(u);
          saveCachedUser(u);
          userRef.current = u;
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            setStoredToken(null);
            clearUserOfflineData();
            setUser(null);
            userRef.current = null;
            setPendingSyncCount(0);
            setScope('public');
          }
        }
      }
      await flushOfflineQueue();
      await refreshScores();
      await refreshOfflineCacheState();
    } catch {
      setIsOffline(true);
    }
  }, [flushOfflineQueue, refreshScores, refreshOfflineCacheState]);

  // Restore login session on load without clearing token on network/offline errors
  useEffect(() => {
    void refreshOfflineCacheState();

    if (getStoredToken()) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setIsOffline(true);
        return;
      }
      api
        .me()
        .then((u) => {
          setUser(u);
          saveCachedUser(u);
          userRef.current = u;
          setIsOffline(false);
          setScope('mine');
          void flushOfflineQueue();
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 401) {
            setStoredToken(null);
            clearUserOfflineData();
            setUser(null);
            setPendingSyncCount(0);
            setScope('public');
          } else {
            setIsOffline(true);
          }
        });
    }
  }, [flushOfflineQueue, refreshOfflineCacheState]);

  // Refresh offline cache badge map when drawer opens
  useEffect(() => {
    if (drawerOpen) {
      void refreshOfflineCacheState();
    }
  }, [drawerOpen, refreshOfflineCacheState]);

  // Online / offline / visibility reconnect listeners
  useEffect(() => {
    const onOffline = () => setIsOffline(true);
    const onOnline = () => {
      void handleRetryOnline();
    };
    const onVisibilityChange = () => {
      if (
        document.visibilityState === 'visible' &&
        (isOfflineRef.current || loadOfflineQueue().length > 0)
      ) {
        void handleRetryOnline();
      }
    };

    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [handleRetryOnline]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refreshScores();
    }, 150);
    return () => window.clearTimeout(timer);
  }, [refreshScores, user]);

  // Load AlignmentPack whenever activeScore changes or updates its align track
  useEffect(() => {
    let active = true;
    setAlignError(null);

    if (!activeScore || !activeScore.has_alignment_track) {
      setAlignPack(null);
      setAlignLoading(false);
      setFollowMode('energy_fallback');
      return;
    }

    setAlignLoading(true);
    api
      .getAlignPack(activeScore.id, activeScore.updated_at)
      .then((pack) => {
        if (!active) return;
        setAlignPack(pack);
        setFollowMode('dtw');
      })
      .catch((err) => {
        if (!active) return;
        setAlignPack(null);
        setFollowMode('energy_fallback');
        setAlignError(err instanceof Error ? err.message : '对齐特征包加载失败');
      })
      .finally(() => {
        if (active) setAlignLoading(false);
      });

    return () => {
      active = false;
    };
  }, [activeScore?.id, activeScore?.has_alignment_track, activeScore?.updated_at]);

  // Load grand-staff layout once per selected score
  useEffect(() => {
    let active = true;
    setLayoutByPage({});
    setLayoutReadyForScoreId(null);
    serverLayoutPageCountRef.current = 0;
    persistedLayoutScoreRef.current = null;

    if (!activeScore) return;

    const scoreId = activeScore.id;
    api
      .getScoreLayout(scoreId, `v${CURRENT_LAYOUT_VERSION}-${activeScore.updated_at || ''}`)
      .then((res) => {
        if (!active) return;
        const isCurrentVersion = (res.layout_version ?? 1) >= CURRENT_LAYOUT_VERSION;
        if (!isCurrentVersion) {
          serverLayoutPageCountRef.current = 0;
          setLayoutByPage({});
          setLayoutReadyForScoreId(scoreId);
          return;
        }
        const map: Record<number, PageLayout> = {};
        for (const p of res.pages) {
          map[p.page] = p;
        }
        serverLayoutPageCountRef.current = res.pages.length;
        setLayoutByPage(map);
        setLayoutReadyForScoreId(scoreId);
      })
      .catch(() => {
        if (!active) return;
        serverLayoutPageCountRef.current = 0;
        setLayoutByPage({});
        setLayoutReadyForScoreId(scoreId);
      });

    return () => {
      active = false;
    };
  }, [activeScore?.id]);

  // Sync live ScoreFollower whenever pack, page count, turn mode, or sensitivity changes
  useEffect(() => {
    const follower = followerRef.current;
    if (!follower) return;
    follower.setAlignmentPack(alignPack, totalPages);
    follower.setTurnMode(turnMode);
    follower.setSensitivity(sensitivity);
    follower.setCurrentPage(currentPage);
    setFollowMode(follower.getFollowMode());
    setCursorFrameFloat(follower.getCurrentFrame());
  }, [alignPack, totalPages]);

  useEffect(() => {
    followerRef.current?.setTurnMode(turnMode);
  }, [turnMode]);

  useEffect(() => {
    followerRef.current?.setSensitivity(sensitivity);
    micRef.current?.setGain(computeMicGain(sensitivity));
  }, [sensitivity]);

  // Cleanup audio, metronome & wake lock on unmount
  useEffect(() => {
    return () => {
      micRef.current?.stop();
      followerRef.current?.stop();
      metronomeRef.current?.dispose();
      void releaseWakeLock();
      if (syncNoticeTimerRef.current !== null) {
        window.clearTimeout(syncNoticeTimerRef.current);
      }
      if (metronomeSaveTimerRef.current !== null) {
        window.clearTimeout(metronomeSaveTimerRef.current);
      }
    };
  }, []);

  // Load per-score metronome settings (localStorage first, then backend if online & logged in)
  useEffect(() => {
    metronomeRef.current?.stop();
    setMetronomeRunning(false);
    setMetronomeBeat(null);
    const scoreId = activeScore?.id;
    if (!scoreId) {
      setMetronomeSetting({ ...DEFAULT_METRONOME_SETTING });
      return;
    }

    const storageKey = `piano_metronome_v1_${scoreId}`;
    let loadedLocal: MetronomeSetting | null = null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<MetronomeSetting>;
        if (parsed && typeof parsed.bpm === 'number') {
          loadedLocal = {
            bpm: Math.max(30, Math.min(240, Math.round(parsed.bpm))),
            time_sig_num:
              parsed.time_sig_num === 2 ||
              parsed.time_sig_num === 3 ||
              parsed.time_sig_num === 4 ||
              parsed.time_sig_num === 6
                ? parsed.time_sig_num
                : 4,
            time_sig_den: parsed.time_sig_den === 8 ? 8 : 4,
            count_in_bars:
              parsed.count_in_bars === 0 || parsed.count_in_bars === 1 || parsed.count_in_bars === 2
                ? parsed.count_in_bars
                : 1,
            metronome_mode:
              parsed.metronome_mode === 'audio_visual' ||
              parsed.metronome_mode === 'visual_only' ||
              parsed.metronome_mode === 'count_in_then_visual'
                ? parsed.metronome_mode
                : 'count_in_then_visual',
          };
        }
      }
    } catch {
      // ignore storage errors
    }
    setMetronomeSetting(loadedLocal ?? { ...DEFAULT_METRONOME_SETTING });

    if (!user || isOffline) return;
    let active = true;
    api
      .getScoreMetronome(scoreId)
      .then((remote) => {
        if (!active || activeScoreRef.current?.id !== scoreId) return;
        setMetronomeSetting(remote);
        try {
          localStorage.setItem(storageKey, JSON.stringify(remote));
        } catch {
          // ignore
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeScore?.id, user?.id, isOffline]);

  const toggleMetronome = useCallback(() => {
    if (!metronomeRef.current) {
      metronomeRef.current = new SmartMetronome((ev) => setMetronomeBeat(ev));
    }
    if (metronomeRunningRef.current) {
      metronomeRef.current.stop();
      setMetronomeRunning(false);
      setMetronomeBeat(null);
    } else {
      metronomeRef.current.start(metronomeSettingRef.current);
      setMetronomeRunning(true);
    }
  }, []);

  const updateMetronomeSetting = useCallback((patch: Partial<MetronomeSetting>) => {
    setMetronomeSetting((prev) => {
      const next: MetronomeSetting = { ...prev, ...patch };
      metronomeRef.current?.updateConfig(next);
      const sid = activeScoreRef.current?.id;
      if (sid) {
        try {
          localStorage.setItem(`piano_metronome_v1_${sid}`, JSON.stringify(next));
        } catch {
          // ignore
        }
        if (metronomeSaveTimerRef.current !== null) {
          window.clearTimeout(metronomeSaveTimerRef.current);
        }
        if (userRef.current && !isOfflineRef.current) {
          metronomeSaveTimerRef.current = window.setTimeout(() => {
            api.saveScoreMetronome(sid, next).catch(() => {});
          }, 400);
        }
      }
      return next;
    });
  }, []);

  const handleTapTempo = useCallback(() => {
    if (!metronomeRef.current) {
      metronomeRef.current = new SmartMetronome((ev) => setMetronomeBeat(ev));
    }
    const detected = metronomeRef.current.recordTap();
    if (detected !== null) {
      updateMetronomeSetting({ bpm: detected });
    }
  }, [updateMetronomeSetting]);

  const toggleSpaceMode = useCallback(() => {
    setSpaceMode((prev) => {
      const next: PedalSpaceMode = prev === 'next_page' ? 'toggle_follow' : 'next_page';
      try {
        localStorage.setItem('piano_pedal_space_mode_v1', next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // Global Bluetooth HID pedal & keyboard navigation listener
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      const action = resolveKeyboardAction({
        key: ev.key,
        code: ev.code,
        repeat: ev.repeat,
        metaKey: ev.metaKey,
        ctrlKey: ev.ctrlKey,
        altKey: ev.altKey,
        shiftKey: ev.shiftKey,
        targetTagName: target?.tagName,
        targetIsContentEditable: Boolean(target?.isContentEditable),
        modalOrDrawerOpen: modalOpenRef.current,
        hasActiveScore: Boolean(activeScoreRef.current),
        spaceMode: spaceModeRef.current,
      });
      if (!action) return;

      ev.preventDefault();
      if (action === 'prev_page' || action === 'next_page') {
        const now = performance.now();
        if (!shouldAcceptPedalTurn(lastPedalTurnMsRef.current, now, 180)) return;
        lastPedalTurnMsRef.current = now;
        const step = modeRef.current === 'spread' ? 2 : 1;
        const delta = action === 'prev_page' ? -step : step;
        goToPageFnRef.current(pageRef.current + delta);
        turnFlashSeqRef.current += 1;
        setExternalTurnFlash({
          dir: action === 'prev_page' ? 'prev' : 'next',
          seq: turnFlashSeqRef.current,
        });
      } else if (action === 'toggle_follow') {
        toggleFollowFnRef.current();
      } else if (action === 'toggle_metronome') {
        toggleMetronomeFnRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleAuthChange = (nextUser: User | null, token?: string | null) => {
    if (token !== undefined) setStoredToken(token);
    setUser(nextUser);
    if (nextUser) {
      saveCachedUser(nextUser);
      setIsOffline(false);
      setScope('mine');
    } else {
      clearUserOfflineData();
      setPendingSyncCount(0);
      setScope('public');
    }
  };

  const handleSelectScore = (score: Score) => {
    setActiveScore(score);
    const startPage = Math.max(1, score.last_page || 1);
    const pages = Math.max(1, score.page_count || 1);
    setCurrentPage(startPage);
    setTotalPages(pages);
    setTurnMode(score.preferred_turn_mode || 'half');
    setPreTurnNextHalf(false);
    setPageProgress(0);
    setCursorFrameFloat(0);
    setCurrentMeasure(1);
    setConfidence(0);
    setIsPedalHeld(false);
    turnerRef.current.resetCooldown();
    followerRef.current?.jumpToPage(startPage);
  };

  const handleScoreUpdated = (updated: Score) => {
    upsertCachedScore(updated);
    if (activeScore && activeScore.id === updated.id) {
      setActiveScore(updated);
    }
  };

  const handleCacheScore = async (score: Score) => {
    setCachingScoreId(score.id);
    try {
      await cacheScoreForOffline(score, getStoredToken());
      upsertCachedScore(score);
      await refreshOfflineCacheState();
      showSyncNotice(`已缓存《${score.title}》供离线使用`);
    } catch (err) {
      showSyncNotice(err instanceof Error ? err.message : '缓存失败');
    } finally {
      setCachingScoreId(null);
    }
  };

  const handleRemoveCachedScore = async (score: Score) => {
    await removeScoreFromOfflineCache(score.id);
    await refreshOfflineCacheState();
    showSyncNotice(`已移除《${score.title}》的本地缓存`);
  };

  const handleCacheScores = async (inputScores: Score[]) => {
    if (isOfflineRef.current) return;
    const targets = inputScores.filter((s) => {
      const info = cachedScoresMap[s.id];
      return !info?.pdfCached || (s.has_alignment_track && !info.alignCached);
    });
    if (targets.length === 0) {
      showSyncNotice('所选乐谱均已离线缓存');
      return;
    }

    let cachedCount = 0;
    try {
      for (let i = 0; i < targets.length; i += 1) {
        const score = targets[i];
        setBatchCachingText(`缓存中 ${i + 1}/${targets.length}...`);
        setCachingScoreId(score.id);
        await cacheScoreForOffline(score, getStoredToken());
        upsertCachedScore(score);
        cachedCount += 1;
      }
      await refreshOfflineCacheState();
      showSyncNotice(`已缓存 ${cachedCount} 首乐谱供离线使用`);
    } catch (err) {
      await refreshOfflineCacheState();
      showSyncNotice(
        err instanceof Error
          ? `批量缓存中断（已缓存 ${cachedCount} 首）：${err.message}`
          : `批量缓存中断（已缓存 ${cachedCount} 首）`
      );
    } finally {
      setCachingScoreId(null);
      setBatchCachingText(null);
    }
  };

  const handleCacheVisibleScores = async () => {
    await handleCacheScores(scores);
  };

  const handleRemoveCachedScores = async (targets: Score[]) => {
    if (targets.length === 0) return;
    for (let i = 0; i < targets.length; i += 1) {
      setBatchCachingText(`清理缓存 ${i + 1}/${targets.length}...`);
      await removeScoreFromOfflineCache(targets[i].id);
    }
    setBatchCachingText(null);
    await refreshOfflineCacheState();
    showSyncNotice(`已移除 ${targets.length} 首乐谱的本地缓存`);
  };

  const handleScoresDeleted = (deletedIds: number[]) => {
    if (deletedIds.length === 0) return;
    const cur = activeScoreRef.current;
    if (cur && deletedIds.includes(cur.id)) {
      if (isFollowing) {
        void stopFollowing();
      }
      setActiveScore(null);
      setAlignPack(null);
      setLayoutByPage({});
      setTotalPages(1);
      setCurrentPage(1);
    }
  };

  const handlePagesDetected = useCallback(
    (scoreId: number, detectedPages: PageLayout[], pdfPageCount: number) => {
      if (activeScoreRef.current?.id !== scoreId) return;

      setLayoutByPage((prev) => {
        const merged: Record<number, PageLayout> = { ...prev };
        for (const pageLayout of detectedPages) {
          if (merged[pageLayout.page]?.source === 'manual') continue;
          merged[pageLayout.page] = pageLayout;
        }

        const allPages = Object.values(merged).sort((a, b) => a.page - b.page);
        void putJsonInRuntimeCache(LAYOUT_CACHE_NAME, getLayoutCachePath(scoreId), {
          score_id: scoreId,
          layout_version: CURRENT_LAYOUT_VERSION,
          page_count: pdfPageCount,
          pages: allPages,
        });

        if (
          !isOfflineRef.current &&
          canEditRef.current &&
          persistedLayoutScoreRef.current !== scoreId &&
          serverLayoutPageCountRef.current < pdfPageCount
        ) {
          persistedLayoutScoreRef.current = scoreId;
          serverLayoutPageCountRef.current = allPages.length;
          api.saveScoreLayout(scoreId, { page_count: pdfPageCount, pages: allPages }).catch(() => {
            persistedLayoutScoreRef.current = null;
          });
        }
        return merged;
      });
    },
    []
  );

  const persistPagePref = (page: number, mode?: TurnMode) => {
    const sc = activeScoreRef.current;
    if (!sc) return;

    const patch: OfflineLibraryPrefPatch = {
      last_page: page,
      ...(mode ? { preferred_turn_mode: mode } : {}),
    };

    patchCachedScorePref(sc.id, patch);
    setScores((prev) =>
      prev.map((s) =>
        s.id === sc.id
          ? {
              ...s,
              last_page: page,
              ...(mode ? { preferred_turn_mode: mode } : {}),
            }
          : s
      )
    );
    setActiveScore((prev) =>
      prev && prev.id === sc.id
        ? {
            ...prev,
            last_page: page,
            ...(mode ? { preferred_turn_mode: mode } : {}),
          }
        : prev
    );

    const u = userRef.current;
    if (!u) return;

    if (isOfflineRef.current) {
      const nextQueue = queueLibraryPref(sc.id, patch);
      setPendingSyncCount(nextQueue.length);
      return;
    }

    api.updateLibraryPref(sc.id, patch).catch((err) => {
      if (isNetworkLikeError(err)) {
        setIsOffline(true);
        const nextQueue = queueLibraryPref(sc.id, patch);
        setPendingSyncCount(nextQueue.length);
      }
    });
  };

  const goToPage = (next: number) => {
    const clamped = Math.max(1, Math.min(next, totalPages));
    setCurrentPage(clamped);
    setPreTurnNextHalf(false);
    setPageProgress(0);
    setIsPedalHeld(false);
    turnerRef.current.resetCooldown();
    followerRef.current?.jumpToPage(clamped);
    if (followerRef.current) {
      setCurrentMeasure(followerRef.current.getCurrentMeasure());
      setCursorFrameFloat(followerRef.current.getCurrentFrame());
    } else if (alignPack) {
      const idx = Math.max(0, Math.min(alignPack.page_anchors.length - 1, clamped - 1));
      setCursorFrameFloat(alignPack.page_anchors[idx]?.start_frame ?? 0);
    } else {
      setCursorFrameFloat(0);
    }
    persistPagePref(clamped);
  };

  const changeTurnMode = (nextMode: TurnMode) => {
    setTurnMode(nextMode);
    setPreTurnNextHalf(false);
    followerRef.current?.setTurnMode(nextMode);
    persistPagePref(currentPage, nextMode);
  };

  const cycleSensitivity = () => {
    const idx = SENSITIVITY_CYCLE.indexOf(sensitivity);
    const next = SENSITIVITY_CYCLE[(idx + 1) % SENSITIVITY_CYCLE.length];
    setSensitivity(next);
  };

  const cycleOverlayMode = () => {
    setOverlayMode((prev) => {
      const next: OverlayMode = prev === 'staff' ? 'dual' : prev === 'dual' ? 'off' : 'staff';
      try {
        localStorage.setItem(OVERLAY_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const handleChangeTuningCents = useCallback((next: number) => {
    const saved = saveStoredTuningCents(next);
    setTuningCents(saved);
    micRef.current?.setTuningCents(saved);
  }, []);

  const handleBookCommitted = async (res: BookCommitResponse) => {
    setBookAnalysis(null);
    await refreshScores();
    if (res.scores.length > 0) {
      handleSelectScore(res.scores[0]);
    }
    setDrawerOpen(false);
    showSyncNotice(res.message);
  };

  const handleBatchCommitted = async (res: BatchCommitResponse) => {
    setBatchAnalysis(null);
    await refreshScores();
    if (res.scores.length > 0) {
      handleSelectScore(res.scores[0]);
    }
    setDrawerOpen(false);
    showSyncNotice(res.message);
  };

  const handleSaveAnchors = async (pageStartMeasures: number[]) => {
    if (!activeScore) return;
    const updatedPack = await api.updateAlignAnchors(activeScore.id, pageStartMeasures);
    setAlignPack(updatedPack);
    followerRef.current?.setAlignmentPack(updatedPack, totalPages);
    followerRef.current?.jumpToPage(currentPage);
    if (followerRef.current) {
      setCursorFrameFloat(followerRef.current.getCurrentFrame());
    }
  };

  const handleSaveLayout = async (pages: PageLayout[]) => {
    if (!activeScore) return;
    const saved = await api.saveScoreLayout(activeScore.id, {
      page_count: totalPages,
      pages,
    });
    const map: Record<number, PageLayout> = {};
    for (const p of saved.pages) {
      map[p.page] = p;
    }
    serverLayoutPageCountRef.current = saved.pages.length;
    persistedLayoutScoreRef.current = activeScore.id;
    setLayoutByPage(map);
  };

  const stopFollowing = async () => {
    micRef.current?.stop();
    followerRef.current?.stop();
    setIsFollowing(false);
    setNeuralStatusLabel(null);
    setAudioLevel(0);
    setIsPedalHeld(false);
    await releaseWakeLock();

    // Save practice session event log (or queue offline for automatic sync on reconnect)
    // Admin accounts do not track personal practice sessions
    if (user && user.role !== 'admin' && activeScore && sessionStartRef.current) {
      const duration = Math.round((Date.now() - sessionStartRef.current) / 1000);
      const events = eventsBufferRef.current;
      if (events.length > 0 || duration >= 5) {
        const avgConfidence =
          events.length > 0
            ? Number(
                (
                  events.reduce((sum, ev) => sum + (ev.confidence || 0), 0) /
                  events.length
                ).toFixed(3)
              )
            : 0;
        const payload = {
          score_id: activeScore.id,
          duration_seconds: duration,
          alignment_events: events.slice(-200),
          metrics_json: {
            follow_mode: alignPack ? 'dtw' : followMode,
            max_page: pageRef.current,
            total_pages: totalRef.current,
            avg_confidence: avgConfidence,
            events_count: events.length,
          },
        };
        if (isOfflineRef.current) {
          const nextQueue = queuePracticeSession(payload);
          setPendingSyncCount(nextQueue.length);
        } else {
          api.savePracticeSession(payload).catch((err) => {
            if (isNetworkLikeError(err)) {
              setIsOffline(true);
              const nextQueue = queuePracticeSession(payload);
              setPendingSyncCount(nextQueue.length);
            }
          });
        }
      }
    }
    sessionStartRef.current = null;
    eventsBufferRef.current = [];
  };

  const toggleFollowing = async () => {
    if (isFollowing) {
      await stopFollowing();
      return;
    }

    setFollowError(null);
    if (!activeScore) {
      setFollowError('请先选择一首乐谱');
      return;
    }

    try {
      const follower = new ScoreFollower({
        onAlignment: (event, progress, meta) => {
          setFollowMode(meta.followMode);
          setPageProgress(progress);
          setCursorFrameFloat(meta.cursorFrameFloat);
          setCurrentMeasure(event.measure_index);
          setConfidence(event.confidence);
          setIsPedalHeld(meta.isPedalHeld);
          if (meta.isActiveAudio) {
            eventsBufferRef.current.push(event);
          }

          const decision = turnerRef.current.evaluate({
            currentPage: pageRef.current,
            totalPages: totalRef.current,
            pageProgress: progress,
            confidence: event.confidence,
            mode: modeRef.current,
            nowMs: event.ts_ms,
          });

          setPreTurnNextHalf(decision.preTurnNextHalf);
          if (decision.reason === 'advance') {
            setCurrentPage(decision.nextPage);
            setPreTurnNextHalf(false);
            follower.setCurrentPage(decision.nextPage);
            persistPagePref(decision.nextPage);

            // In DTW mode, cursorFrame is global across the score — never resetProgress() on page turn!
            if (meta.followMode === 'energy_fallback') {
              setPageProgress(0);
              follower.resetProgress();
            }
          }
        },
      });

      follower.setAlignmentPack(alignPack, totalPages);
      follower.setTurnMode(turnMode);
      follower.setSensitivity(sensitivity);
      follower.setCurrentPage(currentPage);

      const mic = new MicrophoneAdapter();
      await mic.start(
        (frame) => {
          setRawRms(frame.rms);
          setAudioLevel(Math.min(1, Math.sqrt(frame.rms * 16)));
          follower.pushAudioFrame(frame);
        },
        {
          initialGain: computeMicGain(sensitivity),
          initialTuningCents: tuningCents,
          enginePreference: followEnginePref,
          onEngineChange: setAudioEngine,
          onNeuralStatus: (st) => {
            if (st.state === 'loading') {
              setNeuralStatusLabel('载入AI…');
            } else if (st.state === 'ready') {
              setNeuralStatusLabel(null);
            } else {
              setNeuralStatusLabel(null);
              if (st.detail) showSyncNotice(`AI 引擎已自动回退：${st.detail}`);
            }
          },
        }
      );

      follower.start(pageProgress, currentPage);
      micRef.current = mic;
      followerRef.current = follower;
      setFollowMode(follower.getFollowMode());
      setCurrentMeasure(follower.getCurrentMeasure());
      setCursorFrameFloat(follower.getCurrentFrame());
      sessionStartRef.current = Date.now();
      eventsBufferRef.current = [];
      setIsFollowing(true);
      await requestWakeLock();
    } catch (err) {
      setFollowError(err instanceof Error ? err.message : '无法开启麦克风（请确认使用 HTTPS 访问）');
    }
  };

  const currentSplitRatio = useMemo(
    () =>
      computeSmartSplitRatio(
        layoutByPage[currentPage]?.systems ?? [],
        overlayMode === 'dual'
      ),
    [layoutByPage, currentPage, overlayMode]
  );

  const visualProgress = useMemo(() => {
    if (!activeScore) return null;
    return resolveVisualProgress({
      currentPage,
      totalPages,
      turnMode,
      viewProgress: pageProgress,
      followMode: alignPack ? 'dtw' : followMode,
      pack: alignPack,
      cursorFrameFloat,
      layoutByPage,
      dualNotation: overlayMode === 'dual',
      splitRatio: currentSplitRatio,
    });
  }, [
    activeScore,
    currentPage,
    totalPages,
    turnMode,
    pageProgress,
    alignPack,
    followMode,
    cursorFrameFloat,
    layoutByPage,
    overlayMode,
    currentSplitRatio,
  ]);

  goToPageFnRef.current = goToPage;
  toggleFollowFnRef.current = () => {
    void toggleFollowing();
  };
  toggleMetronomeFnRef.current = toggleMetronome;

  const confDotClass =
    confidence >= 0.62
      ? 'bg-emerald-400'
      : confidence >= 0.5
      ? 'bg-amber-400'
      : 'bg-slate-500';

  return (
    <div className="relative h-[100dvh] w-full overflow-hidden bg-slate-950 flex flex-col">
      {/* Top minimal overlay bar */}
      <header className="absolute top-[max(0.75rem,env(safe-area-inset-top))] left-[max(0.75rem,env(safe-area-inset-left))] right-[max(0.75rem,env(safe-area-inset-right))] z-20 flex items-center justify-between gap-2 pointer-events-none">
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="pointer-events-auto flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900/85 backdrop-blur border border-slate-700/80 text-slate-100 text-sm font-medium shadow-lg hover:bg-slate-800"
        >
          <Library className="w-4 h-4 text-amber-400" />
          <span>曲库</span>
        </button>

        {activeScore && (
          <div className="hidden sm:flex items-center gap-2.5 px-4 py-1.5 rounded-full bg-slate-900/80 backdrop-blur border border-slate-700/70 text-xs text-slate-200 shadow">
            <span className="font-medium">{activeScore.title}</span>
            {activeScore.composer && <span className="text-slate-400">· {activeScore.composer}</span>}
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                alignLoading
                  ? 'bg-amber-500/20 text-amber-300'
                  : alignPack
                    ? audioEngine === 'jit_mpe'
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                      : 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-slate-700/80 text-slate-300'
              }`}
            >
              {alignLoading
                ? '加载对齐轨...'
                : neuralStatusLabel
                  ? neuralStatusLabel
                  : alignPack
                    ? audioEngine === 'jit_mpe'
                      ? 'AI 88键跟弹'
                      : 'DTW 精准跟弹'
                    : '音量估算'}
            </span>
            {isFollowing && followMode === 'dtw' && alignPack && (
              <span className="flex items-center gap-1.5 text-[11px] text-slate-300">
                <span className={`w-2 h-2 rounded-full ${confDotClass}`} />
                小节 {currentMeasure}/{alignPack.total_measures}
                {isPedalHeld && <span className="text-amber-300">· 延音保持</span>}
              </span>
            )}
          </div>
        )}

        <div className="pointer-events-auto flex items-center gap-2">
          {isOffline && (
            <button
              type="button"
              onClick={() => void handleRetryOnline()}
              title="点击重试连接 NAS"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full bg-amber-500/20 border border-amber-500/50 text-amber-200 backdrop-blur shadow hover:bg-amber-500/30 whitespace-nowrap"
            >
              <WifiOff className="w-3.5 h-3.5" />
              <span>{pendingSyncCount > 0 ? `离线 · 待同步 ${pendingSyncCount}` : '离线模式'}</span>
            </button>
          )}
          {!isOffline && syncNotice && (
            <span className="text-xs px-3 py-1.5 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 backdrop-blur shadow whitespace-nowrap">
              {syncNotice}
            </span>
          )}
          {(followError || alignError) && (
            <span className="text-xs px-3 py-1.5 rounded-lg bg-rose-500/90 text-white shadow max-w-xs truncate">
              {followError || alignError}
            </span>
          )}
          <button
            type="button"
            onClick={() => setAudioLabOpen(true)}
            title="中央 C 钢琴校音与 iPad AI 算力测速"
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-900/85 backdrop-blur border border-slate-700/80 text-slate-200 text-xs sm:text-sm font-medium shadow-lg hover:bg-slate-800 whitespace-nowrap"
          >
            <Gauge className="w-4 h-4 text-sky-400" />
            <span>调音/测速</span>
            {tuningCents !== 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[10px] font-semibold tabular-nums">
                {tuningCents > 0 ? `+${tuningCents}` : tuningCents}¢
              </span>
            )}
          </button>
        </div>
      </header>

      {/* Main full-screen PDF score canvas */}
      <main className="flex-1 w-full h-full">
        <ScoreViewer
          scoreId={activeScore?.id ?? null}
          scoreTitle={activeScore?.title}
          currentPage={currentPage}
          totalPages={totalPages}
          turnMode={turnMode}
          preTurnNextHalf={preTurnNextHalf}
          showOverlay={overlayMode !== 'off'}
          dualNotation={overlayMode === 'dual'}
          isFollowing={isFollowing}
          followMode={alignPack ? 'dtw' : followMode}
          confidence={confidence}
          currentMeasure={currentMeasure}
          isPedalHeld={isPedalHeld}
          visualProgress={visualProgress}
          layoutByPage={layoutByPage}
          layoutReadyForScoreId={layoutReadyForScoreId}
          externalTurnFlash={externalTurnFlash}
          metronomeBeat={metronomeBeat}
          metronomeRunning={metronomeRunning}
          onPagesLoaded={(count) => {
            setTotalPages(count);
            followerRef.current?.setTotalPages(count);
          }}
          onPdfLoaded={() => {
            window.setTimeout(() => {
              void refreshOfflineCacheState();
            }, 200);
          }}
          onPagesDetected={handlePagesDetected}
          onPrevPage={() => goToPage(currentPage - (turnMode === 'spread' ? 2 : 1))}
          onNextPage={() => goToPage(currentPage + (turnMode === 'spread' ? 2 : 1))}
        />
      </main>

      {/* Smart Metronome floating popover */}
      <MetronomePopover
        open={metronomeOpen}
        running={metronomeRunning}
        setting={metronomeSetting}
        lastBeat={metronomeBeat}
        scoreTitle={activeScore?.title}
        spaceMode={spaceMode}
        onClose={() => setMetronomeOpen(false)}
        onToggleRun={toggleMetronome}
        onUpdateSetting={updateMetronomeSetting}
        onTapTempo={handleTapTempo}
        onToggleSpaceMode={toggleSpaceMode}
      />

      {/* Bottom floating practice control bar (~2x enlarged for piano-stand touch use) */}
      <footer className="fixed inset-x-0 bottom-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] z-20 flex justify-center pointer-events-none">
        <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 sm:gap-3 px-3.5 sm:px-5 py-2.5 sm:py-3.5 rounded-3xl bg-slate-900/92 backdrop-blur border border-slate-700/80 shadow-2xl max-w-full">
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => goToPage(currentPage - (turnMode === 'spread' ? 2 : 1))}
              disabled={!activeScore || currentPage <= 1}
              className="p-3 sm:p-3.5 rounded-2xl text-slate-200 hover:bg-slate-800 disabled:opacity-30 shrink-0"
              title="上一页"
            >
              <ChevronLeft className="w-7 h-7 sm:w-8 sm:h-8" />
            </button>

            <span className="text-base sm:text-xl font-semibold text-slate-200 min-w-[68px] sm:min-w-[84px] text-center whitespace-nowrap tabular-nums shrink-0">
              {activeScore ? `${currentPage} / ${totalPages}` : '- / -'}
            </span>

            <button
              type="button"
              onClick={() => goToPage(currentPage + (turnMode === 'spread' ? 2 : 1))}
              disabled={!activeScore || currentPage >= totalPages}
              className="p-3 sm:p-3.5 rounded-2xl text-slate-200 hover:bg-slate-800 disabled:opacity-30 shrink-0"
              title="下一页"
            >
              <ChevronRight className="w-7 h-7 sm:w-8 sm:h-8" />
            </button>
          </div>

          <div className="hidden sm:block w-px h-10 bg-slate-700 mx-1 shrink-0" />

          {/* Turn mode selector */}
          <div className="flex items-center bg-slate-800 rounded-2xl p-1 sm:p-1.5 gap-1 shrink-0">
            <button
              type="button"
              onClick={() => changeTurnMode('single')}
              title="单页"
              className={`p-2.5 sm:p-3 rounded-xl ${
                turnMode === 'single' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Square className="w-6 h-6 sm:w-7 sm:h-7" />
            </button>
            <button
              type="button"
              onClick={() => changeTurnMode('half')}
              title="半页预翻（推荐，按行隙智能切分）"
              className={`p-2.5 sm:p-3 rounded-xl ${
                turnMode === 'half' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <PanelTop className="w-6 h-6 sm:w-7 sm:h-7" />
            </button>
            <button
              type="button"
              onClick={() => changeTurnMode('spread')}
              title="横屏双页"
              className={`p-2.5 sm:p-3 rounded-xl ${
                turnMode === 'spread' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Columns2 className="w-6 h-6 sm:w-7 sm:h-7" />
            </button>
          </div>

          {/* Visual overlay mode cycle: staff -> dual -> off */}
          <button
            type="button"
            onClick={cycleOverlayMode}
            title="切换谱面光标模式（仅五线谱 / 双谱联动 / 关闭）"
            className={`flex items-center gap-1.5 sm:gap-2 px-3.5 sm:px-4 py-2.5 sm:py-3 rounded-2xl text-sm sm:text-base font-medium whitespace-nowrap shrink-0 transition-colors ${
              overlayMode === 'dual'
                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                : overlayMode === 'staff'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                : 'bg-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <ScanLine className="w-5 h-5 sm:w-6 sm:h-6" />
            <span>
              {overlayMode === 'dual'
                ? '光标:双谱'
                : overlayMode === 'staff'
                ? '光标:五线'
                : '光标:关'}
            </span>
          </button>

          {/* Smart Metronome toggle button */}
          <button
            type="button"
            onClick={() => setMetronomeOpen((prev) => !prev)}
            title="智能节拍器（按曲保存 BPM / 视觉闪烁 / 预备拍 / 快捷键 M）"
            className={`flex items-center gap-1.5 sm:gap-2 px-3.5 sm:px-4 py-2.5 sm:py-3 rounded-2xl text-sm sm:text-base font-medium whitespace-nowrap shrink-0 transition-colors tabular-nums ${
              metronomeRunning
                ? 'bg-sky-500/25 text-sky-200 border border-sky-400/50'
                : metronomeOpen
                  ? 'bg-amber-500/20 text-amber-200 border border-amber-400/45'
                  : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
            }`}
          >
            <Timer className={`w-5 h-5 sm:w-6 sm:h-6 ${metronomeRunning ? 'animate-pulse text-sky-300' : ''}`} />
            <span>{metronomeSetting.bpm}</span>
          </button>

          {/* Mic sensitivity cycle */}
          <button
            type="button"
            onClick={cycleSensitivity}
            title="切换麦克风灵敏度（标准 / 高灵 / 抗噪）"
            className="px-3.5 sm:px-4 py-2.5 sm:py-3 rounded-2xl bg-slate-800 text-sm sm:text-base font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
          >
            麦:{SENSITIVITY_LABELS[sensitivity]}
          </button>

          {/* Page-measure & system anchor calibration button (admin only) */}
          {alignPack && canEditActiveScore && (
            <button
              type="button"
              onClick={() => setCalibratorOpen(true)}
              title="页码与行级小节锚点校准"
              className="flex items-center gap-1.5 sm:gap-2 px-3.5 sm:px-4 py-2.5 sm:py-3 rounded-2xl bg-slate-800 text-sm sm:text-base font-medium text-amber-300 hover:bg-slate-700 whitespace-nowrap shrink-0"
            >
              <SlidersHorizontal className="w-5 h-5 sm:w-6 sm:h-6" />
              <span className="hidden md:inline">页码校准</span>
            </button>
          )}

          <div className="hidden sm:block w-px h-10 bg-slate-700 mx-1 shrink-0" />

          {/* Live acoustic piano score-following toggle */}
          <button
            type="button"
            onClick={toggleFollowing}
            className={`flex items-center gap-2 sm:gap-2.5 px-5 sm:px-6 py-2.5 sm:py-3.5 rounded-2xl text-base sm:text-lg font-semibold whitespace-nowrap transition-colors shrink-0 ${
              isFollowing
                ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                : 'bg-slate-800 text-slate-100 hover:bg-slate-700'
            }`}
          >
            {isFollowing ? <Mic className="w-6 h-6 sm:w-7 sm:h-7" /> : <MicOff className="w-6 h-6 sm:w-7 sm:h-7" />}
            <span>{isFollowing ? '跟弹中' : '开始跟弹'}</span>
          </button>

          {isFollowing && (
            <div className="flex items-center gap-2.5 pl-1 pr-1 shrink-0">
              <div
                className="w-20 sm:w-24 h-3.5 bg-slate-800 rounded-full overflow-hidden"
                title={`实时输入 RMS: ${rawRms.toFixed(4)}`}
              >
                <div
                  className="h-full bg-emerald-400 transition-all duration-75"
                  style={{ width: `${Math.round(audioLevel * 100)}%` }}
                />
              </div>
              <span
                className="text-xs sm:text-sm text-slate-400 font-mono whitespace-nowrap hidden sm:inline"
                title={`引擎: ${audioEngine} · 增益: ${computeMicGain(sensitivity).toFixed(1)}x`}
              >
                {audioEngine === 'jit_mpe' ? 'AI' : audioEngine === 'worklet' ? 'W' : 'A'} {rawRms.toFixed(3)}
              </span>
              <span className="text-sm sm:text-base font-semibold text-slate-200 min-w-[44px] text-right tabular-nums whitespace-nowrap">
                {Math.round(pageProgress * 100)}%
              </span>
            </div>
          )}
        </div>
      </footer>

      {/* Unified Library / Import / Auth / Admin Drawer */}
      <LibraryDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        user={user}
        activeScoreId={activeScore?.id ?? null}
        scores={scores}
        scopeCounts={scopeCounts}
        scope={scope}
        searchQuery={searchQuery}
        onScopeChange={setScope}
        onSearchChange={setSearchQuery}
        onSelectScore={handleSelectScore}
        onRefreshScores={refreshScores}
        onScoreUpdated={handleScoreUpdated}
        onAuthChange={handleAuthChange}
        isOffline={isOffline}
        cachedScoresMap={cachedScoresMap}
        cachingScoreId={cachingScoreId}
        batchCachingText={batchCachingText}
        storageSummary={storageSummary}
        pendingSyncCount={pendingSyncCount}
        onCacheScore={handleCacheScore}
        onCacheScores={handleCacheScores}
        onRemoveCachedScore={handleRemoveCachedScore}
        onRemoveCachedScores={handleRemoveCachedScores}
        onCacheVisibleScores={handleCacheVisibleScores}
        onScoresDeleted={handleScoresDeleted}
        onNotify={showSyncNotice}
        onRetryOnline={handleRetryOnline}
        onOpenBookSplitter={(analysis) => setBookAnalysis(analysis)}
        onOpenBatchImport={(analysis) => setBatchAnalysis(analysis)}
      />

      {/* Songbook Auto-Splitter Modal */}
      <BookSplitterModal
        analysis={bookAnalysis}
        onClose={() => setBookAnalysis(null)}
        onCommitted={handleBookCommitted}
      />

      {/* Batch Score Import & Recognition Modal */}
      <BatchImportModal
        analysis={batchAnalysis}
        onClose={() => setBatchAnalysis(null)}
        onCommitted={handleBatchCommitted}
      />

      {/* Page-Measure & System Anchor Calibration Modal */}
      <AlignCalibratorModal
        open={calibratorOpen}
        onClose={() => setCalibratorOpen(false)}
        pack={alignPack}
        totalPages={totalPages}
        currentMeasure={currentMeasure}
        canEdit={canEditActiveScore}
        isOffline={isOffline}
        layoutByPage={layoutByPage}
        onSave={handleSaveAnchors}
        onSaveLayout={handleSaveLayout}
      />

      {/* Central-C Piano Tuner & iPad AI Compute Probe Modal */}
      <AudioLabModal
        open={audioLabOpen}
        onClose={() => setAudioLabOpen(false)}
        tuningCents={tuningCents}
        onChangeTuningCents={handleChangeTuningCents}
        followEnginePref={followEnginePref}
        onChangeFollowEnginePref={handleChangeFollowEnginePref}
        tunerInitialGain={computeMicGain('normal')}
        isFollowing={isFollowing}
        onStopFollowing={stopFollowing}
      />
    </div>
  );
}
