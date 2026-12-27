import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Library,
  Mic,
  MicOff,
  PanelTop,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import { api, getStoredToken, setStoredToken } from './api/client';
import { AlignCalibratorModal } from './components/AlignCalibratorModal';
import { LibraryDrawer } from './components/LibraryDrawer';
import { ScoreViewer } from './components/ScoreViewer';
import { PageTurner } from './core/pageTurner';
import { ScoreFollower } from './core/scoreFollower';
import {
  AlignmentEvent,
  AlignmentPack,
  FollowMode,
  MicSensitivity,
  Score,
  TurnMode,
  User,
} from './core/types';
import { MicrophoneAdapter } from './platform/audio';
import { releaseWakeLock, requestWakeLock } from './platform/wakeLock';

const SENSITIVITY_CYCLE: MicSensitivity[] = ['normal', 'high', 'low'];
const SENSITIVITY_LABELS: Record<MicSensitivity, string> = {
  normal: '标准',
  high: '高灵',
  low: '抗噪',
};

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [scope, setScope] = useState<'mine' | 'public' | 'all'>('public');
  const [searchQuery, setSearchQuery] = useState('');
  const [scores, setScores] = useState<Score[]>([]);

  const [activeScore, setActiveScore] = useState<Score | null>(null);
  const [alignPack, setAlignPack] = useState<AlignmentPack | null>(null);
  const [alignLoading, setAlignLoading] = useState(false);
  const [alignError, setAlignError] = useState<string | null>(null);
  const [calibratorOpen, setCalibratorOpen] = useState(false);

  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [turnMode, setTurnMode] = useState<TurnMode>('half');
  const [preTurnNextHalf, setPreTurnNextHalf] = useState(false);

  // Audio score-following state
  const [isFollowing, setIsFollowing] = useState(false);
  const [followMode, setFollowMode] = useState<FollowMode>('energy_fallback');
  const [sensitivity, setSensitivity] = useState<MicSensitivity>('normal');
  const [audioLevel, setAudioLevel] = useState(0);
  const [pageProgress, setPageProgress] = useState(0);
  const [currentMeasure, setCurrentMeasure] = useState(1);
  const [confidence, setConfidence] = useState(0);
  const [isPedalHeld, setIsPedalHeld] = useState(false);
  const [followError, setFollowError] = useState<string | null>(null);

  const micRef = useRef<MicrophoneAdapter | null>(null);
  const turnerRef = useRef<PageTurner>(new PageTurner());
  const followerRef = useRef<ScoreFollower | null>(null);
  const sessionStartRef = useRef<number | null>(null);
  const eventsBufferRef = useRef<AlignmentEvent[]>([]);

  // Refs synced for callback closure safety
  const pageRef = useRef(currentPage);
  const totalRef = useRef(totalPages);
  const modeRef = useRef(turnMode);
  const userRef = useRef(user);
  const activeScoreRef = useRef(activeScore);
  pageRef.current = currentPage;
  totalRef.current = totalPages;
  modeRef.current = turnMode;
  userRef.current = user;
  activeScoreRef.current = activeScore;

  const refreshScores = useCallback(async () => {
    try {
      const list = await api.listScores({ scope, q: searchQuery });
      setScores(list);
    } catch {
      if (scope === 'mine') {
        setScope('public');
      }
    }
  }, [scope, searchQuery]);

  // Restore login session on load
  useEffect(() => {
    if (getStoredToken()) {
      api
        .me()
        .then((u) => {
          setUser(u);
          setScope('mine');
        })
        .catch(() => {
          setStoredToken(null);
          setUser(null);
        });
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      refreshScores();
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

  // Sync live ScoreFollower whenever pack, page count, turn mode, or sensitivity changes
  useEffect(() => {
    const follower = followerRef.current;
    if (!follower) return;
    follower.setAlignmentPack(alignPack, totalPages);
    follower.setTurnMode(turnMode);
    follower.setSensitivity(sensitivity);
    follower.setCurrentPage(currentPage);
    setFollowMode(follower.getFollowMode());
  }, [alignPack, totalPages]);

  useEffect(() => {
    followerRef.current?.setTurnMode(turnMode);
  }, [turnMode]);

  useEffect(() => {
    followerRef.current?.setSensitivity(sensitivity);
  }, [sensitivity]);

  // Cleanup audio & wake lock on unmount
  useEffect(() => {
    return () => {
      micRef.current?.stop();
      followerRef.current?.stop();
      releaseWakeLock();
    };
  }, []);

  const handleAuthChange = (nextUser: User | null, token?: string | null) => {
    if (token !== undefined) setStoredToken(token);
    setUser(nextUser);
    setScope(nextUser ? 'mine' : 'public');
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
    setCurrentMeasure(1);
    setConfidence(0);
    setIsPedalHeld(false);
    turnerRef.current.resetCooldown();
    followerRef.current?.jumpToPage(startPage);
  };

  const handleScoreUpdated = (updated: Score) => {
    if (activeScore && activeScore.id === updated.id) {
      setActiveScore(updated);
    }
  };

  const persistPagePref = (page: number, mode?: TurnMode) => {
    const u = userRef.current;
    const sc = activeScoreRef.current;
    if (!u || !sc) return;
    api
      .updateLibraryPref(sc.id, {
        last_page: page,
        ...(mode ? { preferred_turn_mode: mode } : {}),
      })
      .catch(() => {});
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

  const handleSaveAnchors = async (pageStartMeasures: number[]) => {
    if (!activeScore) return;
    const updatedPack = await api.updateAlignAnchors(activeScore.id, pageStartMeasures);
    setAlignPack(updatedPack);
    followerRef.current?.setAlignmentPack(updatedPack, totalPages);
    followerRef.current?.jumpToPage(currentPage);
  };

  const stopFollowing = async () => {
    micRef.current?.stop();
    followerRef.current?.stop();
    setIsFollowing(false);
    setAudioLevel(0);
    setIsPedalHeld(false);
    await releaseWakeLock();

    // Save practice session event log (reserved for future ScoringEngine)
    if (user && activeScore && sessionStartRef.current && eventsBufferRef.current.length > 0) {
      const duration = Math.round((Date.now() - sessionStartRef.current) / 1000);
      api
        .savePracticeSession({
          score_id: activeScore.id,
          duration_seconds: duration,
          alignment_events: eventsBufferRef.current.slice(-200),
        })
        .catch(() => {});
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
      await mic.start((frame) => {
        setAudioLevel(Math.min(1, frame.rms * 6));
        follower.pushAudioFrame(frame);
      });

      follower.start(pageProgress, currentPage);
      micRef.current = mic;
      followerRef.current = follower;
      setFollowMode(follower.getFollowMode());
      setCurrentMeasure(follower.getCurrentMeasure());
      sessionStartRef.current = Date.now();
      eventsBufferRef.current = [];
      setIsFollowing(true);
      await requestWakeLock();
    } catch (err) {
      setFollowError(err instanceof Error ? err.message : '无法开启麦克风（请确认使用 HTTPS 访问）');
    }
  };

  const canEditActiveScore =
    Boolean(user && activeScore && (user.role === 'admin' || activeScore.uploaded_by === user.id));

  const confDotClass =
    confidence >= 0.72
      ? 'bg-emerald-400'
      : confidence >= 0.5
      ? 'bg-amber-400'
      : 'bg-slate-500';

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-slate-950 flex flex-col">
      {/* Top minimal overlay bar */}
      <header className="absolute top-3 left-3 right-3 z-20 flex items-center justify-between gap-2 pointer-events-none">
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
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'bg-slate-700/80 text-slate-300'
              }`}
            >
              {alignLoading ? '加载对齐轨...' : alignPack ? 'DTW 精准跟弹' : '音量估算'}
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
          {(followError || alignError) && (
            <span className="text-xs px-3 py-1.5 rounded-lg bg-rose-500/90 text-white shadow max-w-xs truncate">
              {followError || alignError}
            </span>
          )}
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
          onPagesLoaded={(count) => {
            setTotalPages(count);
            followerRef.current?.setTotalPages(count);
          }}
          onPrevPage={() => goToPage(currentPage - (turnMode === 'spread' ? 2 : 1))}
          onNextPage={() => goToPage(currentPage + (turnMode === 'spread' ? 2 : 1))}
        />
      </main>

      {/* Bottom floating practice control bar */}
      <footer className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3 py-2 rounded-2xl bg-slate-900/90 backdrop-blur border border-slate-700/80 shadow-2xl max-w-[96vw] overflow-x-auto">
        <button
          type="button"
          onClick={() => goToPage(currentPage - (turnMode === 'spread' ? 2 : 1))}
          disabled={!activeScore || currentPage <= 1}
          className="p-2 rounded-xl text-slate-200 hover:bg-slate-800 disabled:opacity-30 shrink-0"
          title="上一页"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>

        <span className="text-xs font-medium text-slate-300 min-w-[54px] text-center shrink-0">
          {activeScore ? `${currentPage} / ${totalPages}` : '- / -'}
        </span>

        <button
          type="button"
          onClick={() => goToPage(currentPage + (turnMode === 'spread' ? 2 : 1))}
          disabled={!activeScore || currentPage >= totalPages}
          className="p-2 rounded-xl text-slate-200 hover:bg-slate-800 disabled:opacity-30 shrink-0"
          title="下一页"
        >
          <ChevronRight className="w-5 h-5" />
        </button>

        <div className="w-px h-6 bg-slate-700 mx-0.5 shrink-0" />

        {/* Turn mode selector */}
        <div className="flex items-center bg-slate-800 rounded-xl p-0.5 shrink-0">
          <button
            type="button"
            onClick={() => changeTurnMode('single')}
            title="单页"
            className={`p-1.5 rounded-lg ${
              turnMode === 'single' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Square className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => changeTurnMode('half')}
            title="半页预翻（推荐）"
            className={`p-1.5 rounded-lg ${
              turnMode === 'half' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <PanelTop className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => changeTurnMode('spread')}
            title="横屏双页"
            className={`p-1.5 rounded-lg ${
              turnMode === 'spread' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Columns2 className="w-4 h-4" />
          </button>
        </div>

        {/* Mic sensitivity cycle */}
        <button
          type="button"
          onClick={cycleSensitivity}
          title="切换麦克风灵敏度（标准 / 高灵 / 抗噪）"
          className="px-2.5 py-1.5 rounded-xl bg-slate-800 text-[11px] font-medium text-slate-200 hover:bg-slate-700 shrink-0"
        >
          麦:{SENSITIVITY_LABELS[sensitivity]}
        </button>

        {/* Page-measure anchor calibration button */}
        {alignPack && (
          <button
            type="button"
            onClick={() => setCalibratorOpen(true)}
            title="页码-小节锚点校准"
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-800 text-[11px] font-medium text-amber-300 hover:bg-slate-700 shrink-0"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span className="hidden md:inline">页码校准</span>
          </button>
        )}

        <div className="w-px h-6 bg-slate-700 mx-0.5 shrink-0" />

        {/* Live acoustic piano score-following toggle */}
        <button
          type="button"
          onClick={toggleFollowing}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium transition-colors shrink-0 ${
            isFollowing
              ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
              : 'bg-slate-800 text-slate-100 hover:bg-slate-700'
          }`}
        >
          {isFollowing ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
          <span>{isFollowing ? '跟弹中' : '开始跟弹'}</span>
        </button>

        {isFollowing && (
          <div className="flex items-center gap-2 pl-1 pr-2 shrink-0">
            <div className="w-12 h-2 bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-emerald-400 transition-all duration-75"
                style={{ width: `${Math.round(audioLevel * 100)}%` }}
              />
            </div>
            <span className="text-[11px] text-slate-300 min-w-[30px] text-right">
              {Math.round(pageProgress * 100)}%
            </span>
          </div>
        )}
      </footer>

      {/* Unified Library / Import / Auth / Admin Drawer */}
      <LibraryDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        user={user}
        activeScoreId={activeScore?.id ?? null}
        scores={scores}
        scope={scope}
        searchQuery={searchQuery}
        onScopeChange={setScope}
        onSearchChange={setSearchQuery}
        onSelectScore={handleSelectScore}
        onRefreshScores={refreshScores}
        onScoreUpdated={handleScoreUpdated}
        onAuthChange={handleAuthChange}
      />

      {/* Page-Measure Anchor Calibration Modal */}
      <AlignCalibratorModal
        open={calibratorOpen}
        onClose={() => setCalibratorOpen(false)}
        pack={alignPack}
        totalPages={totalPages}
        currentMeasure={currentMeasure}
        canEdit={canEditActiveScore}
        onSave={handleSaveAnchors}
      />
    </div>
  );
}
