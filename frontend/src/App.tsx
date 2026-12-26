import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Library,
  Mic,
  MicOff,
  PanelTop,
  Square,
} from 'lucide-react';
import { api, getStoredToken, setStoredToken } from './api/client';
import { LibraryDrawer } from './components/LibraryDrawer';
import { ScoreViewer } from './components/ScoreViewer';
import { PageTurner } from './core/pageTurner';
import { ScoreFollower } from './core/scoreFollower';
import { AlignmentEvent, Score, TurnMode, User } from './core/types';
import { MicrophoneAdapter } from './platform/audio';
import { releaseWakeLock, requestWakeLock } from './platform/wakeLock';

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [scope, setScope] = useState<'mine' | 'public' | 'all'>('public');
  const [searchQuery, setSearchQuery] = useState('');
  const [scores, setScores] = useState<Score[]>([]);

  const [activeScore, setActiveScore] = useState<Score | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [turnMode, setTurnMode] = useState<TurnMode>('half');
  const [preTurnNextHalf, setPreTurnNextHalf] = useState(false);

  // Audio score-following state
  const [isFollowing, setIsFollowing] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [pageProgress, setPageProgress] = useState(0);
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
  pageRef.current = currentPage;
  totalRef.current = totalPages;
  modeRef.current = turnMode;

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
    setCurrentPage(Math.max(1, score.last_page || 1));
    setTotalPages(Math.max(1, score.page_count || 1));
    setTurnMode(score.preferred_turn_mode || 'half');
    setPreTurnNextHalf(false);
    setPageProgress(0);
    followerRef.current?.resetProgress();
  };

  const persistPagePref = (page: number, mode?: TurnMode) => {
    if (!user || !activeScore) return;
    api
      .updateLibraryPref(activeScore.id, {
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
    followerRef.current?.resetProgress();
    persistPagePref(clamped);
  };

  const changeTurnMode = (nextMode: TurnMode) => {
    setTurnMode(nextMode);
    setPreTurnNextHalf(false);
    persistPagePref(currentPage, nextMode);
  };

  const stopFollowing = async () => {
    micRef.current?.stop();
    followerRef.current?.stop();
    setIsFollowing(false);
    setAudioLevel(0);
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
        onAlignment: (event, progress) => {
          setPageProgress(progress);
          eventsBufferRef.current.push(event);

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
            setPageProgress(0);
            follower.resetProgress();
          }
        },
      });

      const mic = new MicrophoneAdapter();
      await mic.start((frame) => {
        setAudioLevel(Math.min(1, frame.rms * 6));
        follower.pushAudioFrame(frame);
      });

      follower.start(pageProgress);
      micRef.current = mic;
      followerRef.current = follower;
      sessionStartRef.current = Date.now();
      eventsBufferRef.current = [];
      setIsFollowing(true);
      await requestWakeLock();
    } catch (err) {
      setFollowError(err instanceof Error ? err.message : '无法开启麦克风（请确认使用 HTTPS 访问）');
    }
  };

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-slate-950 flex flex-col">
      {/* Top minimal overlay bar */}
      <header className="absolute top-3 left-3 right-3 z-20 flex items-center justify-between pointer-events-none">
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="pointer-events-auto flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900/85 backdrop-blur border border-slate-700/80 text-slate-100 text-sm font-medium shadow-lg hover:bg-slate-800"
        >
          <Library className="w-4 h-4 text-amber-400" />
          <span>曲库</span>
        </button>

        {activeScore && (
          <div className="hidden sm:flex items-center gap-2 px-4 py-1.5 rounded-full bg-slate-900/75 backdrop-blur border border-slate-700/60 text-xs text-slate-200 shadow">
            <span className="font-medium">{activeScore.title}</span>
            {activeScore.composer && <span className="text-slate-400">· {activeScore.composer}</span>}
          </div>
        )}

        <div className="pointer-events-auto flex items-center gap-2">
          {followError && (
            <span className="text-xs px-3 py-1.5 rounded-lg bg-rose-500/90 text-white shadow">
              {followError}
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
          onPagesLoaded={(count) => setTotalPages(count)}
          onPrevPage={() => goToPage(currentPage - (turnMode === 'spread' ? 2 : 1))}
          onNextPage={() => goToPage(currentPage + (turnMode === 'spread' ? 2 : 1))}
        />
      </main>

      {/* Bottom floating practice control bar */}
      <footer className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3 py-2 rounded-2xl bg-slate-900/90 backdrop-blur border border-slate-700/80 shadow-2xl">
        <button
          type="button"
          onClick={() => goToPage(currentPage - (turnMode === 'spread' ? 2 : 1))}
          disabled={!activeScore || currentPage <= 1}
          className="p-2 rounded-xl text-slate-200 hover:bg-slate-800 disabled:opacity-30"
          title="上一页"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>

        <span className="text-xs font-medium text-slate-300 min-w-[64px] text-center">
          {activeScore ? `${currentPage} / ${totalPages}` : '- / -'}
        </span>

        <button
          type="button"
          onClick={() => goToPage(currentPage + (turnMode === 'spread' ? 2 : 1))}
          disabled={!activeScore || currentPage >= totalPages}
          className="p-2 rounded-xl text-slate-200 hover:bg-slate-800 disabled:opacity-30"
          title="下一页"
        >
          <ChevronRight className="w-5 h-5" />
        </button>

        <div className="w-px h-6 bg-slate-700 mx-1" />

        {/* Turn mode selector */}
        <div className="flex items-center bg-slate-800 rounded-xl p-0.5">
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

        <div className="w-px h-6 bg-slate-700 mx-1" />

        {/* Live acoustic piano score-following toggle */}
        <button
          type="button"
          onClick={toggleFollowing}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium transition-colors ${
            isFollowing
              ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
              : 'bg-slate-800 text-slate-100 hover:bg-slate-700'
          }`}
        >
          {isFollowing ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
          <span>{isFollowing ? '跟弹中' : '开始跟弹'}</span>
        </button>

        {isFollowing && (
          <div className="flex items-center gap-2 pl-1 pr-2">
            <div className="w-14 h-2 bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-emerald-400 transition-all duration-75"
                style={{ width: `${Math.round(audioLevel * 100)}%` }}
              />
            </div>
            <span className="text-[11px] text-slate-400">{Math.round(pageProgress * 100)}%</span>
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
        onAuthChange={handleAuthChange}
      />
    </div>
  );
}
