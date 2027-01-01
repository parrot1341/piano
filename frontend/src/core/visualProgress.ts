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
 * Expand detected grand-staff boxes downward to encompass paired Jianpu lines
 * on dual-notation teaching scores, leaving dense single-notation classical pages untouched.
 */
export function expandSystemsForDualNotation(systems: SystemBox[]): SystemBox[] {
  if (systems.length === 0) return systems;
  if (systems.length >= 2) {
    const hasInterSystemRoom = systems.slice(0, -1).some((sys, idx) => {
      return systems[idx + 1].top - sys.bottom >= 0.055;
    });
    if (!hasInterSystemRoom) {
      return systems;
    }
  }
  return systems.map((sys, idx) => {
    const h = Math.max(0.01, sys.bottom - sys.top);
    const nextTop = idx + 1 < systems.length ? systems[idx + 1].top : 0.94;
    const availGap = Math.max(0, nextTop - sys.bottom);
    if (availGap < 0.055) {
      return sys;
    }
    const desiredExtra = Math.min(0.21, Math.max(0.15, h * 1.75));
    const extra = Math.min(Math.max(0, availGap - 0.008), desiredExtra);
    const expandedBottom = Math.min(0.96, sys.bottom + extra);
    return {
      ...sys,
      bottom: Number(expandedBottom.toFixed(4)),
    };
  });
}

/**
 * Compute an optimal half-page split ratio snapped to the blank gap between
 * consecutive systems (or dual-notation groups) closest to the vertical midpoint.
 */
export function computeSmartSplitRatio(systems: SystemBox[], dualNotation = false): number {
  if (systems.length < 2) return 0.5;
  const boxes = dualNotation ? expandSystemsForDualNotation(systems) : systems;

  let bestMid: number | null = null;
  let bestDist = Infinity;
  for (let i = 0; i < boxes.length - 1; i++) {
    const mid = (boxes[i].bottom + boxes[i + 1].top) / 2;
    if (mid >= 0.32 && mid <= 0.66) {
      const dist = Math.abs(mid - 0.5);
      if (dist < bestDist) {
        bestDist = dist;
        bestMid = mid;
      }
    }
  }
  return bestMid !== null ? Number(bestMid.toFixed(4)) : 0.5;
}

/**
 * Project a full-page normalized vertical interval [top, bottom] (0..1) into
 * percentage coordinates inside a full, upper-half [0, splitRatio], or lower-half [splitRatio, 1.0] canvas.
 */
export function projectToClipHalf(
  top: number,
  bottom: number,
  clipHalf: 'full' | 'top' | 'bottom',
  splitRatio = 0.5
): ClippedBoxProjection {
  const safeSplit = Math.max(0.15, Math.min(0.85, splitRatio));
  const winStart = clipHalf === 'bottom' ? safeSplit : 0.0;
  const winEnd = clipHalf === 'top' ? safeSplit : 1.0;
  const winSpan = Math.max(0.01, winEnd - winStart);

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
  dualNotation?: boolean;
  splitRatio?: number;
}

function getValidBarlines(sys: SystemBox): number[] | null {
  const bars = sys.barlines;
  if (!Array.isArray(bars) || bars.length < 2) return null;
  for (let i = 0; i < bars.length; i++) {
    const v = bars[i];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return null;
    if (i > 0 && v < bars[i - 1]) return null;
  }
  return bars;
}

function areBarCountsPlausible(systems: SystemBox[], barCounts: number[]): boolean {
  if (barCounts.length === 0 || barCounts.some((c) => c < 1)) return false;
  if (systems.length >= 2) {
    const widths = systems.map((s) => Math.max(0.15, s.right - s.left));
    const maxW = Math.max(...widths);
    const fullDensities: number[] = [];
    for (let i = 0; i < systems.length; i++) {
      if (widths[i] >= maxW * 0.75) {
        fullDensities.push(barCounts[i] / widths[i]);
      }
    }
    if (fullDensities.length >= 2) {
      const minD = Math.min(...fullDensities);
      const maxD = Math.max(...fullDensities);
      if (minD > 0 && maxD / minD > 2.0) {
        return false;
      }
    }
  }
  return true;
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
    dualNotation = false,
    splitRatio = 0.5,
  } = params;

  const safePages = Math.max(1, totalPages);
  const clampedCurrentPage = Math.max(1, Math.min(currentPage, safePages));
  const clampedViewProgress = clamp01(viewProgress);

  let activePage = clampedCurrentPage;
  let activePageProgress = clampedViewProgress;
  let pageStartFrame = 0;
  let pageEndFrame = 1;
  let pageStartMeasure = 1;
  let pageEndMeasure = 1;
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
    pageStartMeasure = matchedAnchor.start_measure;
    pageEndMeasure = Math.max(pageStartMeasure, matchedAnchor.end_measure);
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

  const rawSystems = getSystemsForPage(layoutByPage, activePage);
  const systems = dualNotation ? expandSystemsForDualNotation(rawSystems) : rawSystems;
  const systemCount = systems.length;

  // Check if systems carry valid monotonic start_measure calibration for DTW frame mapping
  let activeSystemIndex = 0;
  let withinSystemProgress = 0;
  let segStartFrame = pageStartFrame;
  let segEndFrame = pageEndFrame;
  let activeSysStartMeasure: number | null = null;
  let activeSysEndMeasure: number | null = null;

  const hasValidMeasureStarts =
    hasPackAnchors &&
    pack !== null &&
    systemCount >= 1 &&
    systems.every((s) => typeof s.start_measure === 'number' && (s.start_measure as number) >= 1) &&
    systems.every(
      (s, idx) => idx === 0 || (s.start_measure as number) >= (systems[idx - 1].start_measure as number)
    );

  // When not manually calibrated, try deriving system measure counts from detected barlines
  const detectedBarArrays = systems.map((s) => getValidBarlines(s));
  const detectedBarCounts = detectedBarArrays.map((b) => (b && b.length >= 2 ? b.length - 1 : 0));
  const allHaveDetectedBars = systemCount >= 1 && detectedBarCounts.every((c) => c >= 1);
  const plausibleBars =
    allHaveDetectedBars && areBarCountsPlausible(systems, detectedBarCounts);
  const totalDetectedBars = detectedBarCounts.reduce((acc, c) => acc + c, 0);
  const pageMeasureCount = Math.max(1, pageEndMeasure - pageStartMeasure + 1);
  const hasAutoMeasureStarts =
    !hasValidMeasureStarts &&
    hasPackAnchors &&
    pack !== null &&
    plausibleBars &&
    totalDetectedBars === pageMeasureCount;

  if ((hasValidMeasureStarts || hasAutoMeasureStarts) && pack) {
    const sysStartMeasures: number[] = [];
    if (hasValidMeasureStarts) {
      for (let i = 0; i < systemCount; i++) {
        sysStartMeasures.push(systems[i].start_measure as number);
      }
    } else {
      let curM = pageStartMeasure;
      for (let i = 0; i < systemCount; i++) {
        sysStartMeasures.push(curM);
        curM += detectedBarCounts[i];
      }
    }

    const frameClamped = Math.max(pageStartFrame, Math.min(pageEndFrame, cursorFrameFloat));
    const sysStartFrames: number[] = [];
    for (let i = 0; i < systemCount; i++) {
      if (i === 0) {
        sysStartFrames.push(pageStartFrame);
      } else {
        const sf = firstFrameForMeasure(
          pack.frame_measures,
          sysStartMeasures[i],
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
    segStartFrame = sysStartFrames[activeSystemIndex];
    segEndFrame =
      activeSystemIndex + 1 < systemCount
        ? sysStartFrames[activeSystemIndex + 1]
        : pageEndFrame;
    withinSystemProgress = clamp01(
      (frameClamped - segStartFrame) / Math.max(1, segEndFrame - segStartFrame)
    );
    activeSysStartMeasure = sysStartMeasures[activeSystemIndex];
    if (activeSystemIndex + 1 < systemCount) {
      activeSysEndMeasure = Math.max(
        activeSysStartMeasure,
        sysStartMeasures[activeSystemIndex + 1] - 1
      );
    } else {
      activeSysEndMeasure = Math.max(activeSysStartMeasure, pageEndMeasure);
    }
  } else {
    // Prefer plausible detected barline counts as system weights, else visual widths
    const weights =
      plausibleBars && totalDetectedBars > 0
        ? detectedBarCounts
        : systems.map((sys) => Math.max(0.15, sys.right - sys.left));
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
  const activeBars = detectedBarArrays[activeSystemIndex];
  let playheadX: number;

  if (activeBars && activeBars.length >= 3) {
    const barCount = activeBars.length - 1;
    let barIdx = 0;
    let inBarFrac = 0;

    const sysMeasureCount =
      activeSysStartMeasure !== null && activeSysEndMeasure !== null
        ? activeSysEndMeasure - activeSysStartMeasure + 1
        : 0;

    if (
      hasPackAnchors &&
      pack &&
      activeSysStartMeasure !== null &&
      sysMeasureCount === barCount &&
      segEndFrame > segStartFrame
    ) {
      const safeStart = Math.max(0, Math.min(pack.frame_measures.length - 1, segStartFrame));
      const safeEnd = Math.max(safeStart, Math.min(pack.frame_measures.length - 1, segEndFrame - 1));
      const curFrameIdx = Math.max(safeStart, Math.min(safeEnd, Math.floor(cursorFrameFloat)));
      const curMeasure = pack.frame_measures[curFrameIdx] ?? activeSysStartMeasure;

      let mStartF = curFrameIdx;
      while (mStartF > safeStart && pack.frame_measures[mStartF - 1] === curMeasure) {
        mStartF--;
      }
      let mEndF = curFrameIdx + 1;
      while (mEndF <= safeEnd && pack.frame_measures[mEndF] === curMeasure) {
        mEndF++;
      }

      barIdx = Math.max(0, Math.min(barCount - 1, curMeasure - activeSysStartMeasure));
      inBarFrac = clamp01((cursorFrameFloat - mStartF) / Math.max(1, mEndF - mStartF));
    } else {
      const scaled = withinSystemProgress * barCount;
      barIdx = Math.max(0, Math.min(barCount - 1, Math.floor(scaled)));
      inBarFrac = clamp01(scaled - barIdx);
    }

    const rawL = activeBars[barIdx];
    const rawR = activeBars[barIdx + 1];
    const segSpan = Math.max(0.01, rawR - rawL);
    const barStart =
      barIdx === 0
        ? Math.min(rawR - 0.008, rawL + Math.min(clefPad, segSpan * 0.35))
        : Math.min(rawR - 0.006, rawL + 0.004);
    const barEnd = Math.max(barStart + 0.006, rawR - 0.004);
    playheadX = Number((barStart + inBarFrac * (barEnd - barStart)).toFixed(4));
  } else {
    const playStart = systemBox.left + clefPad;
    const playEnd = Math.max(playStart + 0.02, systemBox.right - 0.008);
    playheadX = Number((playStart + withinSystemProgress * (playEnd - playStart)).toFixed(4));
  }

  let nextCue: { page: number; systemBox: SystemBox } | null = null;
  if (withinSystemProgress >= 0.8) {
    if (activeSystemIndex + 1 < systemCount) {
      nextCue = { page: activePage, systemBox: systems[activeSystemIndex + 1] };
    } else if (activePage < safePages) {
      const rawNextSystems = getSystemsForPage(layoutByPage, activePage + 1);
      const nextSystems = dualNotation
        ? expandSystemsForDualNotation(rawNextSystems)
        : rawNextSystems;
      if (nextSystems.length > 0) {
        nextCue = { page: activePage + 1, systemBox: nextSystems[0] };
      }
    }
  }

  const midY = (systemBox.top + systemBox.bottom) * 0.5;
  const activeHalf: 'top' | 'bottom' = midY < splitRatio ? 'top' : 'bottom';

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
