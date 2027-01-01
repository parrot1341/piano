import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PageTurner, resolveTapTurnDirection } from '../core/pageTurner';
import { buildFallbackSystems, detectPageSystems } from '../core/systemDetector';
import { FollowMode, MetronomeBeatEvent, PageLayout, TurnMode } from '../core/types';
import {
  VisualProgressState,
  computeSmartSplitRatio,
  projectToClipHalf,
} from '../core/visualProgress';
import { api } from '../api/client';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface ScoreViewerProps {
  scoreId: number | null;
  scoreTitle?: string;
  currentPage: number;
  totalPages: number;
  turnMode: TurnMode;
  preTurnNextHalf: boolean;
  showOverlay: boolean;
  dualNotation?: boolean;
  isFollowing: boolean;
  followMode: FollowMode;
  confidence: number;
  currentMeasure: number;
  isPedalHeld: boolean;
  visualProgress: VisualProgressState | null;
  layoutByPage: Record<number, PageLayout>;
  layoutReadyForScoreId: number | null;
  externalTurnFlash?: { dir: 'prev' | 'next'; seq: number } | null;
  metronomeBeat?: MetronomeBeatEvent | null;
  metronomeRunning?: boolean;
  onPagesLoaded: (count: number) => void;
  onPdfLoaded?: (scoreId: number) => void;
  onPagesDetected: (scoreId: number, pages: PageLayout[], totalPages: number) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
}

interface OverlayRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function getToneClasses(isFollowing: boolean, confidence: number, isPedalHeld: boolean) {
  if (!isFollowing) {
    return {
      bandBg: 'rgba(148, 163, 184, 0.14)',
      bandBorder: 'rgba(100, 116, 139, 0.65)',
      lineBg: 'bg-slate-500/70',
      lineGlow: '',
      pillBg: 'bg-slate-700/90 text-slate-100',
      railFill: 'bg-slate-400/70',
      cueBorder: 'border-slate-400/60',
    };
  }
  if (isPedalHeld || confidence < 0.62) {
    return {
      bandBg: 'rgba(251, 191, 36, 0.16)',
      bandBorder: 'rgba(245, 158, 11, 0.90)',
      lineBg: 'bg-amber-500',
      lineGlow: 'shadow-[0_0_8px_rgba(245,158,11,0.75)]',
      pillBg: 'bg-amber-500 text-slate-950',
      railFill: 'bg-amber-400',
      cueBorder: 'border-amber-500/70',
    };
  }
  return {
    bandBg: 'rgba(16, 185, 129, 0.13)',
    bandBorder: 'rgba(16, 185, 129, 0.92)',
    lineBg: 'bg-emerald-500',
    lineGlow: 'shadow-[0_0_8px_rgba(16,185,129,0.75)]',
    pillBg: 'bg-emerald-500 text-slate-950',
    railFill: 'bg-emerald-400',
    cueBorder: 'border-emerald-500/70',
  };
}

const PdfPageCanvas: React.FC<{
  pdf: PDFDocumentProxy;
  pageNumber: number;
  clipHalf?: 'top' | 'bottom' | 'full';
  splitRatio?: number;
  className?: string;
  showOverlay: boolean;
  isFollowing: boolean;
  followMode: FollowMode;
  confidence: number;
  currentMeasure: number;
  isPedalHeld: boolean;
  visualProgress: VisualProgressState | null;
}> = ({
  pdf,
  pageNumber,
  clipHalf = 'full',
  splitRatio = 0.5,
  className = '',
  showOverlay,
  isFollowing,
  followMode,
  confidence,
  currentMeasure,
  isPedalHeld,
  visualProgress,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [rect, setRect] = useState<OverlayRect | null>(null);
  const [renderVersion, setRenderVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let renderTask: { cancel: () => void } | null = null;

    async function render() {
      if (!canvasRef.current || pageNumber < 1 || pageNumber > pdf.numPages) return;
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const targetWidth = 1100;
        const scale = (targetWidth / baseViewport.width) * dpr;
        const viewport = page.getViewport({ scale });

        const offscreen = document.createElement('canvas');
        offscreen.width = viewport.width;
        offscreen.height = viewport.height;
        const offCtx = offscreen.getContext('2d');
        if (!offCtx) return;

        renderTask = page.render({ canvasContext: offCtx, viewport });
        await (renderTask as unknown as { promise: Promise<void> }).promise;
        if (cancelled || !canvasRef.current) return;

        const target = canvasRef.current;
        const ctx = target.getContext('2d');
        if (!ctx) return;

        const splitPx = Math.max(
          1,
          Math.min(viewport.height - 1, Math.round(viewport.height * splitRatio))
        );

        if (clipHalf === 'top') {
          target.width = viewport.width;
          target.height = splitPx;
          ctx.drawImage(offscreen, 0, 0, viewport.width, splitPx, 0, 0, viewport.width, splitPx);
        } else if (clipHalf === 'bottom') {
          const remH = Math.max(1, viewport.height - splitPx);
          target.width = viewport.width;
          target.height = remH;
          ctx.drawImage(offscreen, 0, splitPx, viewport.width, remH, 0, 0, viewport.width, remH);
        } else {
          target.width = viewport.width;
          target.height = viewport.height;
          ctx.drawImage(offscreen, 0, 0);
        }
        setRenderVersion((v) => v + 1);
      } catch {
        // Ignore cancelled renders on rapid page flips
      }
    }

    render();
    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [pdf, pageNumber, clipHalf, splitRatio]);

  // Measure rendered canvas inside its relative container without affecting Safari flexbox sizing
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const measure = () => {
      if (!canvasRef.current) return;
      const el = canvasRef.current;
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setRect({
          left: el.offsetLeft,
          top: el.offsetTop,
          width: el.clientWidth,
          height: el.clientHeight,
        });
      }
    };

    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(canvas);
    if (canvas.parentElement) ro?.observe(canvas.parentElement);
    window.addEventListener('resize', measure);

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [renderVersion, pageNumber, clipHalf]);

  const tone = getToneClasses(isFollowing, confidence, isPedalHeld);
  const activeProj =
    showOverlay && visualProgress && visualProgress.activePage === pageNumber
      ? projectToClipHalf(
          visualProgress.systemBox.top,
          visualProgress.systemBox.bottom,
          clipHalf,
          splitRatio
        )
      : null;

  const cueProj =
    showOverlay && visualProgress?.nextCue && visualProgress.nextCue.page === pageNumber
      ? projectToClipHalf(
          visualProgress.nextCue.systemBox.top,
          visualProgress.nextCue.systemBox.bottom,
          clipHalf,
          splitRatio
        )
      : null;

  const activeBox = visualProgress?.systemBox;
  const playheadLeftPct = visualProgress ? visualProgress.playheadX * 100 : 0;

  return (
    <>
      <canvas
        ref={canvasRef}
        className={`block max-w-full max-h-full w-auto h-auto bg-parchment shadow-sm ${className}`}
      />
      {showOverlay && rect && (activeProj?.visible || cueProj?.visible) && (
        <div
          className="pointer-events-none absolute overflow-hidden z-[5]"
          style={{
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
          }}
        >
          {/* Active Grand-Staff Highlight Band */}
          {activeProj?.visible && activeBox && (
            <>
              <div
                className="absolute mix-blend-multiply rounded-sm transition-[top,height,left,width] duration-75 ease-out"
                style={{
                  top: `${activeProj.topPct}%`,
                  height: `${activeProj.heightPct}%`,
                  left: `${activeBox.left * 100}%`,
                  width: `${Math.max(4, (activeBox.right - activeBox.left) * 100)}%`,
                  backgroundColor: tone.bandBg,
                  borderLeft: `3px solid ${tone.bandBorder}`,
                }}
              />
              {/* Smooth Vertical Playhead Line */}
              <div
                className={`absolute w-[2.5px] -translate-x-1/2 rounded-full transition-[left,top,height] duration-[45ms] ease-linear ${tone.lineBg} ${tone.lineGlow} ${isPedalHeld ? 'animate-pulse' : ''}`}
                style={{
                  left: `${playheadLeftPct}%`,
                  top: `${activeProj.topPct}%`,
                  height: `${activeProj.heightPct}%`,
                }}
              >
                {followMode === 'dtw' && activeProj.topPct >= 0 && (
                  <span
                    className={`absolute -top-5 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded text-[10px] font-semibold leading-none whitespace-nowrap shadow ${tone.pillBg}`}
                  >
                    M{currentMeasure}
                  </span>
                )}
                {isPedalHeld && (
                  <span className="absolute -bottom-1.5 left-1/2 -translate-x-1/2 w-2 h-2 rounded-full bg-amber-300 shadow" />
                )}
              </div>
            </>
          )}

          {/* Next-System Entrance Pre-Cue Bracket */}
          {cueProj?.visible && visualProgress?.nextCue && (
            <div
              className={`absolute border-l-[3px] border-t border-b rounded-l-sm animate-pulse ${tone.cueBorder}`}
              style={{
                top: `${cueProj.topPct}%`,
                height: `${cueProj.heightPct}%`,
                left: `${Math.max(0.5, visualProgress.nextCue.systemBox.left * 100 - 0.6)}%`,
                width: '2.2%',
              }}
            />
          )}
        </div>
      )}
    </>
  );
};

export const ScoreViewer: React.FC<ScoreViewerProps> = ({
  scoreId,
  scoreTitle,
  currentPage,
  totalPages,
  turnMode,
  preTurnNextHalf,
  showOverlay,
  dualNotation = false,
  isFollowing,
  followMode,
  confidence,
  currentMeasure,
  isPedalHeld,
  visualProgress,
  layoutByPage,
  layoutReadyForScoreId,
  externalTurnFlash,
  metronomeBeat,
  metronomeRunning = false,
  onPagesLoaded,
  onPdfLoaded,
  onPagesDetected,
  onPrevPage,
  onNextPage,
}) => {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tapFlash, setTapFlash] = useState<'top' | 'bottom' | 'left' | 'right' | null>(null);
  const [beatPulse, setBeatPulse] = useState<'down' | 'weak' | 'countin' | null>(null);
  const tapFlashTimerRef = useRef<number | null>(null);
  const beatPulseTimerRef = useRef<number | null>(null);
  const scannedScoreIdRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (tapFlashTimerRef.current !== null) {
        window.clearTimeout(tapFlashTimerRef.current);
      }
      if (beatPulseTimerRef.current !== null) {
        window.clearTimeout(beatPulseTimerRef.current);
      }
    };
  }, []);

  // Trigger subtle half-screen flash when turned via Bluetooth pedal / keyboard
  useEffect(() => {
    if (!externalTurnFlash) return;
    const isPortrait = typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
    const flashZone: 'top' | 'bottom' | 'left' | 'right' = isPortrait
      ? externalTurnFlash.dir === 'prev'
        ? 'top'
        : 'bottom'
      : externalTurnFlash.dir === 'prev'
        ? 'left'
        : 'right';
    setTapFlash(flashZone);
    if (tapFlashTimerRef.current !== null) {
      window.clearTimeout(tapFlashTimerRef.current);
    }
    tapFlashTimerRef.current = window.setTimeout(() => setTapFlash(null), 220);
  }, [externalTurnFlash?.seq]);

  // Trigger visual edge pulse on each metronome beat (zero mic interference)
  useEffect(() => {
    if (!metronomeRunning || !metronomeBeat) {
      setBeatPulse(null);
      return;
    }
    setBeatPulse(metronomeBeat.isCountIn ? 'countin' : metronomeBeat.isDownbeat ? 'down' : 'weak');
    if (beatPulseTimerRef.current !== null) {
      window.clearTimeout(beatPulseTimerRef.current);
    }
    beatPulseTimerRef.current = window.setTimeout(() => setBeatPulse(null), 180);
  }, [metronomeBeat?.seq, metronomeRunning]);

  useEffect(() => {
    let active = true;
    let loadedDoc: PDFDocumentProxy | null = null;
    scannedScoreIdRef.current = null;

    if (!scoreId) {
      setPdf(null);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);

    api
      .fetchPdfBytes(scoreId)
      .then((bytes) => pdfjsLib.getDocument({ data: bytes }).promise)
      .then((doc) => {
        if (!active) {
          doc.destroy().catch(() => {});
          return;
        }
        loadedDoc = doc;
        setPdf(doc);
        onPagesLoaded(doc.numPages);
        onPdfLoaded?.(scoreId);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'PDF 加载失败');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (loadedDoc) loadedDoc.destroy().catch(() => {});
    };
  }, [scoreId]);

  // Background multi-page grand-staff system scanner (runs once per loaded score for missing pages)
  useEffect(() => {
    if (!pdf || !scoreId || layoutReadyForScoreId !== scoreId) return;
    if (scannedScoreIdRef.current === scoreId) return;

    const missingPages: number[] = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const existing = layoutByPage[p];
      if (!existing || existing.systems.length === 0) {
        missingPages.push(p);
      }
    }
    scannedScoreIdRef.current = scoreId;
    if (missingPages.length === 0) return;

    let cancelled = false;
    async function scanMissing() {
      const detected: PageLayout[] = [];
      for (const pageNum of missingPages) {
        if (cancelled) return;
        try {
          const page = await pdf!.getPage(pageNum);
          if (cancelled) return;
          const base = page.getViewport({ scale: 1 });
          const targetW = 800;
          const viewport = page.getViewport({ scale: targetW / Math.max(1, base.width) });
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(viewport.width));
          canvas.height = Math.max(1, Math.round(viewport.height));
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            await (page.render({ canvasContext: ctx, viewport }) as unknown as {
              promise: Promise<void>;
            }).promise;
            if (cancelled) return;
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const boxes = detectPageSystems(img.data, canvas.width, canvas.height);
            detected.push({
              page: pageNum,
              source: boxes.length > 0 ? 'detected' : 'fallback',
              systems: boxes.length > 0 ? boxes : buildFallbackSystems(4),
            });
          }
        } catch {
          detected.push({
            page: pageNum,
            source: 'fallback',
            systems: buildFallbackSystems(4),
          });
        }
        // Yield to UI thread so page rendering & audio stay smooth on iPad
        await new Promise((r) => window.setTimeout(r, 0));
      }
      if (!cancelled && detected.length > 0) {
        onPagesDetected(scoreId!, detected, pdf!.numPages);
      }
    }

    scanMissing();
    return () => {
      cancelled = true;
    };
  }, [pdf, scoreId, layoutReadyForScoreId, layoutByPage, onPagesDetected]);

  if (!scoreId) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-slate-400 px-6 text-center">
        <div className="w-16 h-16 rounded-2xl bg-slate-800/80 border border-slate-700 flex items-center justify-center mb-4 text-2xl">
          🎹
        </div>
        <h2 className="text-xl font-semibold text-slate-200 mb-2">选择一首乐谱开始练习</h2>
        <p className="text-sm max-w-md text-slate-400">
          点击左上角「曲库」抽屉，搜索公共曲库或我的曲库，或直接导入扫描版 PDF 乐谱。
        </p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full text-slate-300">
        <div className="animate-pulse text-sm">正在加载《{scoreTitle}》乐谱...</div>
      </div>
    );
  }

  if (error || !pdf) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-rose-400 px-6 text-center">
        <p className="text-sm">{error || '未能加载乐谱文件'}</p>
      </div>
    );
  }

  const baseHalfView = PageTurner.computeHalfPageView(currentPage, totalPages || pdf.numPages, preTurnNextHalf);
  const topSplit = computeSmartSplitRatio(layoutByPage[baseHalfView.topPage]?.systems ?? [], dualNotation);
  const bottomSplit = computeSmartSplitRatio(layoutByPage[baseHalfView.bottomPage]?.systems ?? [], dualNotation);
  const halfView = PageTurner.computeHalfPageView(
    currentPage,
    totalPages || pdf.numPages,
    preTurnNextHalf,
    bottomSplit
  );
  const tone = getToneClasses(isFollowing, confidence, isPedalHeld);
  const railPct = Math.round((visualProgress?.viewProgress ?? 0) * 100);
  const isTopFocused = turnMode === 'half' && showOverlay && visualProgress?.activeHalf === 'top' && !halfView.isPreTurned;
  const isBottomFocused = turnMode === 'half' && showOverlay && visualProgress?.activeHalf === 'bottom';

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    // Ignore clicks on explicit interactive child elements
    if ((e.target as HTMLElement | null)?.closest('button, a, input, select, textarea')) {
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const dir = resolveTapTurnDirection({
      turnMode,
      x,
      y,
      width: rect.width,
      height: rect.height,
    });
    if (!dir) return;

    const isPortrait = rect.height > rect.width;
    const flashZone: 'top' | 'bottom' | 'left' | 'right' = isPortrait
      ? dir === 'prev'
        ? 'top'
        : 'bottom'
      : dir === 'prev'
        ? 'left'
        : 'right';

    setTapFlash(flashZone);
    if (tapFlashTimerRef.current !== null) {
      window.clearTimeout(tapFlashTimerRef.current);
    }
    tapFlashTimerRef.current = window.setTimeout(() => setTapFlash(null), 220);

    if (dir === 'prev') {
      onPrevPage();
    } else {
      onNextPage();
    }
  };

  return (
    <div
      onClick={handleStageClick}
      className="relative w-full h-full flex items-center justify-center overflow-hidden bg-slate-900 select-none cursor-pointer"
    >
      {/* Subtle tap feedback flash for portrait (top/bottom) and landscape (left/right) turns */}
      {tapFlash && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute z-30 bg-white/10 transition-opacity duration-200 ${
            tapFlash === 'top'
              ? 'inset-x-0 top-0 h-1/2 border-b border-white/20'
              : tapFlash === 'bottom'
                ? 'inset-x-0 bottom-0 h-1/2 border-t border-white/20'
                : tapFlash === 'left'
                  ? 'inset-y-0 left-0 w-1/2 border-r border-white/20'
                  : 'inset-y-0 right-0 w-1/2 border-l border-white/20'
          }`}
        />
      )}

      {/* Visual metronome edge pulse (zero mic interference) */}
      {beatPulse && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-30 transition-opacity duration-150 ${
            beatPulse === 'countin'
              ? 'ring-[6px] ring-inset ring-amber-400/80 shadow-[inset_0_0_28px_rgba(251,191,36,0.35)]'
              : beatPulse === 'down'
                ? 'ring-[6px] ring-inset ring-emerald-400/75 shadow-[inset_0_0_24px_rgba(52,211,153,0.3)]'
                : 'ring-[3px] ring-inset ring-sky-400/45'
          }`}
        />
      )}

      {/* Compact top-center metronome beat pill when active */}
      {metronomeRunning && metronomeBeat && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-[max(3.4rem,calc(env(safe-area-inset-top)+2.75rem))] left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-900/80 backdrop-blur border border-slate-700/70 shadow"
        >
          {metronomeBeat.isCountIn && (
            <span className="text-[10px] font-semibold text-amber-300 mr-0.5">预备</span>
          )}
          {Array.from({ length: metronomeBeat.beatsPerBar }, (_, i) => {
            const isCur = metronomeBeat.beatInBar === i;
            return (
              <span
                key={i}
                className={`rounded-full transition-transform duration-75 ${
                  i === 0 ? 'w-2.5 h-2.5' : 'w-2 h-2'
                } ${
                  isCur
                    ? metronomeBeat.isCountIn
                      ? 'bg-amber-400 scale-125'
                      : i === 0
                        ? 'bg-emerald-400 scale-125'
                        : 'bg-sky-400 scale-110'
                    : 'bg-slate-600/70'
                }`}
              />
            );
          })}
        </div>
      )}

      {/* L1 Edge Vertical Progress Rail with 68% Pre-Turn and 92% Auto-Turn ticks */}
      {showOverlay && (
        <div
          className="pointer-events-none absolute right-3 top-16 bottom-28 w-2 z-20 flex flex-col items-center"
          aria-hidden="true"
        >
          <div className="relative w-1.5 h-full rounded-full bg-slate-700/60 overflow-visible shadow-inner">
            <div
              className={`w-full rounded-full transition-[height] duration-100 ease-linear ${tone.railFill}`}
              style={{ height: `${railPct}%` }}
            />
            {turnMode === 'half' && (
              <div
                className="absolute -left-1.5 right-0 flex items-center justify-end"
                style={{ top: '68%' }}
              >
                <span
                  className={`mr-2 text-[9px] px-1 rounded leading-tight whitespace-nowrap ${
                    preTurnNextHalf
                      ? 'bg-amber-500 text-slate-950 font-semibold'
                      : 'bg-slate-800/90 text-amber-300/90'
                  }`}
                >
                  预翻
                </span>
                <span
                  className={`w-3.5 h-[2px] rounded-full ${
                    preTurnNextHalf ? 'bg-amber-400' : 'bg-amber-400/70'
                  }`}
                />
              </div>
            )}
            <div
              className="absolute -left-1.5 right-0 flex items-center justify-end"
              style={{ top: '92%' }}
            >
              <span className="mr-2 text-[9px] px-1 rounded bg-slate-800/90 text-emerald-300/90 leading-tight whitespace-nowrap">
                翻页
              </span>
              <span className="w-3.5 h-[2px] rounded-full bg-emerald-400/80" />
            </div>
          </div>
        </div>
      )}

      {turnMode === 'spread' ? (
        <div className="flex items-center justify-center gap-3 h-full w-full px-16 pt-4 pb-24 sm:pb-28">
          <div className="relative flex-1 h-full flex items-center justify-end">
            <PdfPageCanvas
              pdf={pdf}
              pageNumber={currentPage}
              className="rounded-lg shadow-2xl"
              showOverlay={showOverlay}
              isFollowing={isFollowing}
              followMode={followMode}
              confidence={confidence}
              currentMeasure={currentMeasure}
              isPedalHeld={isPedalHeld}
              visualProgress={visualProgress}
            />
          </div>
          {currentPage < pdf.numPages && (
            <div className="relative flex-1 h-full flex items-center justify-start">
              <PdfPageCanvas
                pdf={pdf}
                pageNumber={currentPage + 1}
                className="rounded-lg shadow-2xl"
                showOverlay={showOverlay}
                isFollowing={isFollowing}
                followMode={followMode}
                confidence={confidence}
                currentMeasure={currentMeasure}
                isPedalHeld={isPedalHeld}
                visualProgress={visualProgress}
              />
            </div>
          )}
        </div>
      ) : turnMode === 'half' ? (
        <div className="flex flex-col items-center justify-center h-full w-full px-10 pt-3 pb-24 sm:pb-28 gap-0">
          <div
            style={{ flexGrow: Math.max(0.15, topSplit), flexBasis: 0 }}
            className={`relative w-full min-h-0 flex items-end justify-center overflow-hidden rounded-t-lg transition-shadow ${
              isTopFocused ? 'ring-1 ring-inset ring-emerald-400/45' : ''
            }`}
          >
            <PdfPageCanvas
              pdf={pdf}
              pageNumber={halfView.topPage}
              clipHalf="top"
              splitRatio={topSplit}
              className="rounded-t-lg shadow-2xl"
              showOverlay={showOverlay}
              isFollowing={isFollowing}
              followMode={followMode}
              confidence={confidence}
              currentMeasure={currentMeasure}
              isPedalHeld={isPedalHeld}
              visualProgress={visualProgress}
            />
            {halfView.isPreTurned && (
              <span className="absolute top-2 right-6 px-2.5 py-0.5 rounded-full bg-amber-500/90 text-slate-950 text-xs font-medium shadow z-10">
                预翻：第 {halfView.topPage} 页上半
              </span>
            )}
          </div>
          <div className="w-full max-w-3xl h-0.5 bg-amber-400/70 shadow-sm z-10 shrink-0" />
          <div
            style={{ flexGrow: Math.max(0.15, 1 - bottomSplit), flexBasis: 0 }}
            className={`relative w-full min-h-0 flex items-start justify-center overflow-hidden rounded-b-lg transition-shadow ${
              isBottomFocused ? 'ring-1 ring-inset ring-emerald-400/45' : ''
            }`}
          >
            <PdfPageCanvas
              pdf={pdf}
              pageNumber={halfView.bottomPage}
              clipHalf="bottom"
              splitRatio={bottomSplit}
              className="rounded-b-lg shadow-2xl"
              showOverlay={showOverlay}
              isFollowing={isFollowing}
              followMode={followMode}
              confidence={confidence}
              currentMeasure={currentMeasure}
              isPedalHeld={isPedalHeld}
              visualProgress={visualProgress}
            />
          </div>
        </div>
      ) : (
        <div className="relative flex items-center justify-center h-full w-full px-10 pt-4 pb-24 sm:pb-28">
          <PdfPageCanvas
            pdf={pdf}
            pageNumber={currentPage}
            className="rounded-lg shadow-2xl"
            showOverlay={showOverlay}
            isFollowing={isFollowing}
            followMode={followMode}
            confidence={confidence}
            currentMeasure={currentMeasure}
            isPedalHeld={isPedalHeld}
            visualProgress={visualProgress}
          />
        </div>
      )}
    </div>
  );
};
