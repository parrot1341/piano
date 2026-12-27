import { normalizeAnchorsForPageCount } from './scoreFollower';
import { AlignmentPack, FollowMode, PageLayout, SystemBox, TurnMode } from './types';
import { buildFallbackSystems } from './systemDetector';

export interface VisualProgressState {
  activePage: number;
  activePageProgress: number;
  viewProgress: number;
  activeSystemIndex: number;
  systemCount: number;
  systemBox: SystemBox;
  nextCue: { page: number; systemBox: SystemBox } | null;
  playheadX: number;
  withinSystemProgress: number;
  activeHalf: 'top' | 'bottom';
}

export interface ClippedBoxProjection {
  visible: boolean;
  topPct: number;
  heightPct: number;
}

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function firstFrameForMeasure(
  frameMeasures: number[],
  targetMeasure: number,
  startFrame: number,
  endFrame: number
): number {
  const safeStart = Math.max(0, startFrame);
  const safeEnd = Math.max(safeStart, Math.min(frameMeasures.length - 1, endFrame - 1));
  for (let i = safeStart; i <= safeEnd; i++) {
    if ((frameMeasures[i] ?? 1) >= targetMeasure) {
      return i;
    }
  }
  return safeEnd;
}

function getSystemsForPage(
  layoutByPage: Record<number, PageLayout>,
  page: number
): SystemBox[] {
  const layout = layoutByPage[page];
  if (layout && layout.systems.length > 0) {
    return layout.systems;
  }
  return buildFallbackSystems(4);
}

/**
 * Project a full-page normalized vertical interval [top, bottom] (0..1) into
 * percentage coordinates inside a full, upper-half [0, 0.5], or lower-half [0.5, 1.0] canvas.
 */
export function projectToClipHalf(
  top: number,
  bottom: number,
  clipHalf: 'full' | 'top' | 'bottom'
): ClippedBoxProjection {
  const winStart = clipHalf === 'bottom' ? 0.5 : 0.0;
  const winEnd = clipHalf === 'top' ? 0.5 : 1.0;
  const winSpan = winEnd - winStart;

  const visTop = Math.max(winStart, top);
  const visBottom = Math.min(winEnd, bottom);
  if (visBottom <= visTop) {
    return { visible: false, topPct: 0, heightPct: 0 };
  }

  return {
    visible: true,
    topPct: Number((((visTop - winStart) / winSpan) * 100).toFixed(3)),
    heightPct: Number((((visBottom - visTop) / winSpan) * 100).toFixed(3)),
  };
}

export interface ResolveVisualProgressParams {
  currentPage: number;
  totalPages: number;
  turnMode: TurnMode;
  viewProgress: number;
  followMode: FollowMode;
  pack: AlignmentPack | null;
  cursorFrameFloat: number;
  layoutByPage: Record<number, PageLayout>;
}

/**
 * Maps real-time score-following state onto normalized on-page system coordinates
 * for L1 edge rail + L2 grand-staff highlight band & horizontal playhead cursor.
 */
export function resolveVisualProgress(
  params: ResolveVisualProgressParams
): VisualProgressState {
  const {
    currentPage,
    totalPages,
    turnMode,
    viewProgress,
    followMode,
    pack,
    cursorFrameFloat,
    layoutByPage,
  } = params;

  const safePages = Math.max(1, totalPages);
  const clampedCurrentPage = Math.max(1, Math.min(currentPage, safePages));
  const clampedViewProgress = clamp01(viewProgress);

  let activePage = clampedCurrentPage;
  let activePageProgress = clampedViewProgress;
  let pageStartFrame = 0;
  let pageEndFrame = 1;
  let hasPackAnchors = false;

  if (followMode === 'dtw' && pack && pack.total_frames > 0) {
    const anchors = normalizeAnchorsForPageCount(pack, safePages);
    const frameClamped = Math.max(0, Math.min(pack.total_frames - 1, cursorFrameFloat));

    let matchedAnchor = anchors[Math.min(anchors.length - 1, clampedCurrentPage - 1)];
    for (const a of anchors) {
      if (frameClamped >= a.start_frame && frameClamped < a.end_frame) {
        matchedAnchor = a;
        break;
      }
    }
    if (frameClamped >= anchors[anchors.length - 1].start_frame) {
      matchedAnchor = anchors[anchors.length - 1];
    }

    activePage = matchedAnchor.page;
    pageStartFrame = matchedAnchor.start_frame;
    pageEndFrame = Math.max(pageStartFrame + 1, matchedAnchor.end_frame);
    activePageProgress = clamp01((frameClamped - pageStartFrame) / (pageEndFrame - pageStartFrame));
    hasPackAnchors = true;
  } else if (turnMode === 'spread' && clampedCurrentPage < safePages) {
    if (clampedViewProgress < 0.5) {
      activePage = clampedCurrentPage;
      activePageProgress = clampedViewProgress * 2;
    } else {
      activePage = clampedCurrentPage + 1;
      activePageProgress = (clampedViewProgress - 0.5) * 2;
    }
  }

  const systems = getSystemsForPage(layoutByPage, activePage);
  const systemCount = systems.length;

  // Check if systems carry valid monotonic start_measure calibration for DTW frame mapping
  let activeSystemIndex = 0;
  let withinSystemProgress = 0;

  const hasValidMeasureStarts =
    hasPackAnchors &&
    pack !== null &&
    systemCount >= 1 &&
    systems.every((s) => typeof s.start_measure === 'number' && (s.start_measure as number) >= 1) &&
    systems.every(
      (s, idx) => idx === 0 || (s.start_measure as number) >= (systems[idx - 1].start_measure as number)
    );

  if (hasValidMeasureStarts && pack) {
    const frameClamped = Math.max(pageStartFrame, Math.min(pageEndFrame, cursorFrameFloat));
    const sysStartFrames: number[] = [];
    for (let i = 0; i < systemCount; i++) {
      if (i === 0) {
        sysStartFrames.push(pageStartFrame);
      } else {
        const sf = firstFrameForMeasure(
          pack.frame_measures,
          systems[i].start_measure as number,
          pageStartFrame,
          pageEndFrame
        );
        sysStartFrames.push(Math.max(sysStartFrames[i - 1], Math.min(pageEndFrame - 1, sf)));
      }
    }

    activeSystemIndex = 0;
    for (let i = 0; i < systemCount; i++) {
      if (frameClamped >= sysStartFrames[i]) activeSystemIndex = i;
    }
    const segStart = sysStartFrames[activeSystemIndex];
    const segEnd =
      activeSystemIndex + 1 < systemCount
        ? sysStartFrames[activeSystemIndex + 1]
        : pageEndFrame;
    withinSystemProgress = clamp01((frameClamped - segStart) / Math.max(1, segEnd - segStart));
  } else {
    // Width-weighted proportional distribution across detected systems
    const weights = systems.map((sys) => Math.max(0.15, sys.right - sys.left));
    const totalW = weights.reduce((acc, w) => acc + w, 0) || 1;
    let cum = 0;
    activeSystemIndex = systemCount - 1;
    withinSystemProgress = 1;
    for (let i = 0; i < systemCount; i++) {
      const segW = weights[i] / totalW;
      if (activePageProgress <= cum + segW || i === systemCount - 1) {
        activeSystemIndex = i;
        withinSystemProgress = clamp01((activePageProgress - cum) / Math.max(1e-6, segW));
        break;
      }
      cum += segW;
    }
  }

  const systemBox = systems[activeSystemIndex];
  const boxW = Math.max(0.05, systemBox.right - systemBox.left);
  const clefPad = Math.min(0.055, boxW * 0.08);
  const playStart = systemBox.left + clefPad;
  const playEnd = Math.max(playStart + 0.02, systemBox.right - 0.008);
  const playheadX = Number((playStart + withinSystemProgress * (playEnd - playStart)).toFixed(4));

  let nextCue: { page: number; systemBox: SystemBox } | null = null;
  if (withinSystemProgress >= 0.8) {
    if (activeSystemIndex + 1 < systemCount) {
      nextCue = { page: activePage, systemBox: systems[activeSystemIndex + 1] };
    } else if (activePage < safePages) {
      const nextSystems = getSystemsForPage(layoutByPage, activePage + 1);
      if (nextSystems.length > 0) {
        nextCue = { page: activePage + 1, systemBox: nextSystems[0] };
      }
    }
  }

  const midY = (systemBox.top + systemBox.bottom) * 0.5;
  const activeHalf: 'top' | 'bottom' = midY < 0.5 ? 'top' : 'bottom';

  return {
    activePage,
    activePageProgress,
    viewProgress: clampedViewProgress,
    activeSystemIndex,
    systemCount,
    systemBox,
    nextCue,
    playheadX,
    withinSystemProgress,
    activeHalf,
  };
}
