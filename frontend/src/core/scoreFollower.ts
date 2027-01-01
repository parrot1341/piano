import {
  AlignmentEvent,
  AlignmentPack,
  AudioFrame,
  FollowMode,
  MicSensitivity,
  PageAnchor,
  TurnMode,
} from './types';

export interface ScoreFollowerMeta {
  followMode: FollowMode;
  isActiveAudio: boolean;
  isPedalHeld: boolean;
  totalMeasures: number;
  matchedPage: number;
  cursorFrame: number;
  cursorFrameFloat: number;
}

export interface ScoreFollowerListener {
  onAlignment: (
    event: AlignmentEvent,
    pageProgress: number,
    meta: ScoreFollowerMeta
  ) => void;
}

const SENSITIVITY_RMS_GATE: Record<MicSensitivity, number> = {
  high: 0.0025,
  normal: 0.005,
  low: 0.015,
};

const GAMMA = 0.90;
const TRANS_PENALTY = [0.0015, 0.0, 0.014, 0.042] as const;
const NORMAL_BACK_WIN = 38; // ~3.0s at 80ms hop
const NORMAL_FWD_WIN = 48;  // ~3.8s at 80ms hop (~1.9 measures, avoids rondo teleport)
const RECOVERY_BACK_WIN = 75;
const RECOVERY_FWD_WIN = 150;
const LOW_CONF_RECOVERY_FRAMES = 28; // ~2.2s mismatch before widening local window
const PEDAL_HOLD_MIN_FRAMES = 7;     // ~560ms sustained decay without onset

function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < 12; i++) {
    const v = vec[i] || 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm <= 1e-8) {
    return new Array<number>(12).fill(0);
  }
  const out = new Array<number>(12);
  for (let i = 0; i < 12; i++) {
    out[i] = (vec[i] || 0) / norm;
  }
  return out;
}

function dot12(a: number[] | Float32Array, b: number[]): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += (a[i] || 0) * (b[i] || 0);
  }
  return sum;
}

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

export function normalizeAnchorsForPageCount(
  pack: AlignmentPack,
  targetPageCount: number
): PageAnchor[] {
  const pages = Math.max(1, targetPageCount);
  if (pack.page_anchors.length === pages) {
    return pack.page_anchors.map((a) => ({ ...a }));
  }

  const totalFrames = Math.max(1, pack.total_frames);
  const frameMeasures = pack.frame_measures;
  const anchors: PageAnchor[] = [];
  for (let p = 0; p < pages; p++) {
    const sf = Math.min(totalFrames - 1, Math.round((p * totalFrames) / pages));
    const ef =
      p + 1 < pages
        ? Math.min(totalFrames, Math.max(sf + 1, Math.round(((p + 1) * totalFrames) / pages)))
        : totalFrames;
    const sm = frameMeasures[sf] ?? 1;
    const em = frameMeasures[Math.max(sf, Math.min(totalFrames - 1, ef - 1))] ?? sm;
    anchors.push({
      page: p + 1,
      start_frame: sf,
      end_frame: ef,
      start_measure: sm,
      end_measure: Math.max(sm, em),
    });
  }
  return anchors;
}

/**
 * Real-time acoustic piano score follower (pure TS, zero DOM/React imports).
 *
 * - `dtw` mode: Uses 12-dim L2-normalized Chroma + Onset Discounted Forward Viterbi
 *   with causal windowing, silence gate, and sustain-pedal decay hold guard.
 * - `energy_fallback` mode: Preserves Phase 1 volume-based progression for PDF-only scores.
 */
export class ScoreFollower {
  private listener: ScoreFollowerListener;
  private isListening = false;

  private pack: AlignmentPack | null = null;
  private refChroma: Float32Array[] = [];
  private refOnsets: Float32Array = new Float32Array(0);
  private anchors: PageAnchor[] = [];
  private totalPages = 1;
  private currentPage = 1;
  private turnMode: TurnMode = 'half';
  private sensitivity: MicSensitivity = 'normal';

  // DTW / Viterbi state
  private refSupport: Float32Array[] = [];
  private refIsSilent: Uint8Array = new Uint8Array(0);
  private scores: Float64Array = new Float64Array(0);
  private scratchScores: Float64Array = new Float64Array(0);
  private cursorFrame = 0;
  private lowConfFrames = 0;
  private stagnantActiveFrames = 0;
  private stagnantAnchorFrame = 0;
  private ambientFloor = 0.003;
  private lastActiveConfidence = 0;
  private quietFrames = 0;
  private backwardIntentFrames = 0;
  private pendingFwdTarget = -1;
  private pendingFwdFrames = 0;

  // Sustain-pedal decay guard
  private prevRms = 0;
  private prevChroma: number[] = new Array<number>(12).fill(0);
  private decayHoldFrames = 0;

  // Fallback energy mode state
  private fallbackMeasureIndex = 1;
  private fallbackBeatOffset = 0;
  private fallbackPageProgress = 0;

  constructor(listener: ScoreFollowerListener) {
    this.listener = listener;
  }

  public getFollowMode(): FollowMode {
    return this.pack && this.pack.total_frames > 0 ? 'dtw' : 'energy_fallback';
  }

  public getCurrentMeasure(): number {
    if (this.pack && this.pack.frame_measures.length > 0) {
      const idx = Math.max(0, Math.min(this.pack.frame_measures.length - 1, Math.round(this.cursorFrame)));
      return this.pack.frame_measures[idx] ?? 1;
    }
    return this.fallbackMeasureIndex;
  }

  public getCurrentFrame(): number {
    return Math.round(this.cursorFrame);
  }

  public setSensitivity(sensitivity: MicSensitivity): void {
    this.sensitivity = sensitivity;
  }

  public setTurnMode(mode: TurnMode): void {
    this.turnMode = mode;
  }

  public setCurrentPage(page: number): void {
    this.currentPage = Math.max(1, Math.min(page, this.totalPages));
  }

  public setTotalPages(totalPages: number): void {
    this.totalPages = Math.max(1, totalPages);
    if (this.pack) {
      this.anchors = normalizeAnchorsForPageCount(this.pack, this.totalPages);
      this.currentPage = Math.max(1, Math.min(this.currentPage, this.totalPages));
    }
  }

  public setAlignmentPack(pack: AlignmentPack | null, actualTotalPages?: number): void {
    this.pack = pack;
    if (!pack || pack.total_frames <= 0 || pack.chroma_frames.length === 0) {
      this.refChroma = [];
      this.refSupport = [];
      this.refOnsets = new Float32Array(0);
      this.refIsSilent = new Uint8Array(0);
      this.anchors = [];
      this.scores = new Float64Array(0);
      this.scratchScores = new Float64Array(0);
      this.cursorFrame = 0;
      this.stagnantActiveFrames = 0;
      this.stagnantAnchorFrame = 0;
      this.lastActiveConfidence = 0;
      this.quietFrames = 0;
      this.backwardIntentFrames = 0;
      this.pendingFwdTarget = -1;
      this.pendingFwdFrames = 0;
      return;
    }

    const n = pack.chroma_frames.length;
    this.refIsSilent = new Uint8Array(n);
    this.refSupport = new Array<Float32Array>(n);
    this.refChroma = pack.chroma_frames.map((row, idx) => {
      let sumSq = 0;
      for (let k = 0; k < 12; k++) {
        const v = row[k] || 0;
        sumSq += v * v;
      }
      if (Math.sqrt(sumSq) <= 1e-4) {
        this.refIsSilent[idx] = 1;
        this.refSupport[idx] = new Float32Array(12);
        return new Float32Array(12);
      }
      const norm = l2Normalize(row);
      const sup = new Float32Array(12);
      for (let k = 0; k < 12; k++) {
        sup[k] = Math.min(1, (norm[k] || 0) / 0.42);
      }
      this.refSupport[idx] = sup;
      return Float32Array.from(norm);
    });
    this.refOnsets = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      this.refOnsets[i] = clamp01(pack.frame_onsets[i] ?? 0);
    }

    this.totalPages = Math.max(1, actualTotalPages ?? pack.page_count ?? 1);
    this.anchors = normalizeAnchorsForPageCount(pack, this.totalPages);
    this.scores = new Float64Array(n);
    this.scratchScores = new Float64Array(n);
    this.seedPriorAtPage(this.currentPage);
  }

  public start(initialPageProgress = 0, startPage?: number): void {
    this.isListening = true;
    if (startPage !== undefined) {
      this.setCurrentPage(startPage);
    }
    if (this.getFollowMode() === 'dtw' && this.pack) {
      const anchor = this.getAnchor(this.currentPage);
      const span = Math.max(1, anchor.end_frame - anchor.start_frame);
      const targetFrame = Math.min(
        this.pack.total_frames - 1,
        Math.max(anchor.start_frame, Math.round(anchor.start_frame + clamp01(initialPageProgress) * span))
      );
      this.seedPriorAtFrame(targetFrame);
    } else {
      this.fallbackPageProgress = clamp01(initialPageProgress);
    }
    this.decayHoldFrames = 0;
    this.lowConfFrames = 0;
    this.stagnantActiveFrames = 0;
    this.stagnantAnchorFrame = this.cursorFrame;
    this.lastActiveConfidence = 0;
    this.quietFrames = 0;
    this.backwardIntentFrames = 0;
    this.pendingFwdTarget = -1;
    this.pendingFwdFrames = 0;
    this.prevRms = 0;
    this.prevChroma = new Array<number>(12).fill(0);
  }

  public stop(): void {
    this.isListening = false;
  }

  public resetProgress(): void {
    this.fallbackMeasureIndex = 1;
    this.fallbackBeatOffset = 0;
    this.fallbackPageProgress = 0;
    this.decayHoldFrames = 0;
    this.lowConfFrames = 0;
    this.stagnantActiveFrames = 0;
    this.stagnantAnchorFrame = 0;
    this.lastActiveConfidence = 0;
    this.quietFrames = 0;
    this.backwardIntentFrames = 0;
    this.pendingFwdTarget = -1;
    this.pendingFwdFrames = 0;
    if (this.pack && this.pack.total_frames > 0) {
      this.seedPriorAtPage(this.currentPage);
    } else {
      this.cursorFrame = 0;
    }
  }

  public jumpToPage(page: number): void {
    this.setCurrentPage(page);
    this.fallbackPageProgress = 0;
    this.decayHoldFrames = 0;
    this.lowConfFrames = 0;
    this.stagnantActiveFrames = 0;
    this.lastActiveConfidence = 0;
    this.quietFrames = 0;
    this.backwardIntentFrames = 0;
    this.pendingFwdTarget = -1;
    this.pendingFwdFrames = 0;
    if (this.pack && this.pack.total_frames > 0) {
      this.seedPriorAtPage(this.currentPage);
    }
  }

  /**
   * Process an incoming audio frame (extracted by Web AudioWorklet now,
   * or AVAudioEngine in a future native iOS/iPadOS client).
   */
  public pushAudioFrame(frame: AudioFrame): void {
    if (!this.isListening) return;

    if (this.getFollowMode() === 'dtw' && this.pack) {
      this.processDtwFrame(frame, this.pack);
    } else {
      this.processFallbackFrame(frame);
    }
  }

  private getAnchor(page: number): PageAnchor {
    if (this.anchors.length === 0) {
      return { page: 1, start_frame: 0, end_frame: 1, start_measure: 1, end_measure: 1 };
    }
    const idx = Math.max(0, Math.min(this.anchors.length - 1, page - 1));
    return this.anchors[idx];
  }

  private findPageForFrame(frameIdx: number): number {
    for (let i = 0; i < this.anchors.length; i++) {
      const a = this.anchors[i];
      if (frameIdx >= a.start_frame && frameIdx < a.end_frame) {
        return a.page;
      }
    }
    return this.anchors.length > 0 ? this.anchors[this.anchors.length - 1].page : 1;
  }

  private computeViewProgress(framePos: number): number {
    const startAnchor = this.getAnchor(this.currentPage);
    let endFrame = startAnchor.end_frame;
    if (this.turnMode === 'spread' && this.currentPage < this.totalPages) {
      endFrame = this.getAnchor(this.currentPage + 1).end_frame;
    }
    const span = Math.max(1, endFrame - startAnchor.start_frame);
    return clamp01((framePos - startAnchor.start_frame) / span);
  }

  private seedPriorAtPage(page: number): void {
    const anchor = this.getAnchor(page);
    this.seedPriorAtFrame(anchor.start_frame);
  }

  private seedPriorAtFrame(targetFrame: number): void {
    const n = this.scores.length;
    if (n === 0) return;
    const clamped = Math.max(0, Math.min(n - 1, Math.round(targetFrame)));
    this.scores.fill(0);
    // Gentle Gaussian-like prior centered at cursor so initial onset locks cleanly
    const spread = 8;
    const lo = Math.max(0, clamped - spread);
    const hi = Math.min(n - 1, clamped + spread);
    for (let j = lo; j <= hi; j++) {
      const dist = j - clamped;
      this.scores[j] = 0.75 * Math.exp(-(dist * dist) / 10);
    }
    this.cursorFrame = clamped;
    this.lowConfFrames = 0;
    this.stagnantActiveFrames = 0;
    this.stagnantAnchorFrame = clamped;
    this.pendingFwdTarget = -1;
    this.pendingFwdFrames = 0;
  }

  private processDtwFrame(frame: AudioFrame, pack: AlignmentPack): void {
    const n = pack.total_frames;
    const liveOnset = clamp01(frame.onset ?? 0);
    const liveChroma = l2Normalize(frame.chroma);
    const baseGate = SENSITIVITY_RMS_GATE[this.sensitivity];

    // Adapt ambient noise floor slowly downward and very slowly upward during quiet moments
    if (frame.rms < this.ambientFloor) {
      this.ambientFloor = 0.9 * this.ambientFloor + 0.1 * frame.rms;
    } else if (frame.rms < baseGate * 1.4 && liveOnset < 0.08) {
      this.ambientFloor = 0.985 * this.ambientFloor + 0.015 * frame.rms;
    }
    const effectiveGate = Math.max(baseGate, this.ambientFloor * 1.8);

    const isQuiet = frame.rms < effectiveGate && liveOnset < 0.12;
    const chromaDiffSim = dot12(this.prevChroma, liveChroma);

    if (isQuiet) {
      // Hold cursor position and softly preserve visual confidence during brief musical breaths
      this.quietFrames += 1;
      this.decayHoldFrames = 0;
      this.prevRms = frame.rms;
      const heldConf =
        this.quietFrames <= 10
          ? this.lastActiveConfidence * 0.96
          : this.lastActiveConfidence * Math.pow(0.85, this.quietFrames - 10);
      this.emitDtw(frame.tsMs, liveChroma, clamp01(heldConf), false, false, pack);
      return;
    }
    this.quietFrames = 0;

    // Sustain-pedal decay guard: decaying loudness + unchanging harmony + no new attack
    const isDecayingSameHarmony =
      liveOnset < 0.11 &&
      this.prevRms > 0 &&
      frame.rms <= this.prevRms * 1.04 &&
      chromaDiffSim > 0.95;

    if (isDecayingSameHarmony) {
      this.decayHoldFrames += 1;
    } else {
      this.decayHoldFrames = 0;
    }

    this.prevRms = frame.rms;
    this.prevChroma = liveChroma;

    if (this.decayHoldFrames >= PEDAL_HOLD_MIN_FRAMES) {
      // Freeze forward transitions while piano sustain pedal rings out
      const holdSim = dot12(this.refChroma[Math.round(this.cursorFrame)], liveChroma);
      this.emitDtw(frame.tsMs, liveChroma, clamp01(holdSim), true, true, pack);
      return;
    }

    const inRecovery = this.lowConfFrames >= LOW_CONF_RECOVERY_FRAMES;
    const center = Math.round(this.cursorFrame);

    // Detect upcoming empty/OMR-missed reference frames (e.g., missing treble staff measures)
    const scanEnd = Math.min(n - 1, center + 60);
    let silentAheadCount = 0;
    for (let k = center; k <= scanEnd; k++) {
      if (this.refIsSilent[k] === 1) silentAheadCount += 1;
    }
    const nearEmptyGap = silentAheadCount >= 8;

    // Only accumulate stagnation when near an empty gap, in recovery, or confidence is weak (< 0.62)
    if (
      (nearEmptyGap || inRecovery || this.lastActiveConfidence < 0.62) &&
      Math.abs(this.cursorFrame - this.stagnantAnchorFrame) <= 8
    ) {
      this.stagnantActiveFrames += 1;
    } else {
      this.stagnantAnchorFrame = this.cursorFrame;
      this.stagnantActiveFrames = 0;
    }
    const allowBridge = nearEmptyGap || inRecovery || this.stagnantActiveFrames >= 24;
    const maxFwdBridge = nearEmptyGap ? 90 : 110;
    const bridgeDiscount = Math.min(0.08, Math.max(0, this.stagnantActiveFrames - 24) * 0.004);
    const applyPinDecay = this.stagnantActiveFrames >= 24 && (nearEmptyGap || inRecovery);
    const pinDecay = applyPinDecay ? Math.min(0.18, (this.stagnantActiveFrames - 23) * 0.008) : 0;

    const backWin = inRecovery ? RECOVERY_BACK_WIN : NORMAL_BACK_WIN;
    const fwdWin = inRecovery
      ? RECOVERY_FWD_WIN
      : allowBridge
        ? Math.max(NORMAL_FWD_WIN, maxFwdBridge)
        : NORMAL_FWD_WIN;

    const winStart = Math.max(0, center - backWin);
    const winEnd = Math.min(n - 1, center + fwdWin);

    let peakPrevScore = 0;
    for (let k = winStart; k <= winEnd; k++) {
      if (this.scores[k] > peakPrevScore) peakPrevScore = this.scores[k];
    }

    const computeBaseSim = (idx: number): number => {
      const rawDot = dot12(this.refChroma[idx], liveChroma);
      const supRow = this.refSupport[idx];
      let support = 0;
      for (let k = 0; k < 12; k++) {
        const lv = liveChroma[k] || 0;
        support += lv * lv * (supRow[k] || 0);
      }
      return 0.65 * rawDot + 0.35 * support;
    };

    const localCursorSim = this.refIsSilent[center] === 1 ? 0.45 : computeBaseSim(center);
    const allowShortSkip = inRecovery || nearEmptyGap || localCursorSim < 0.40;

    let bestFrame = center;
    let bestPenalized = -Infinity;
    let bestRawScore = 0;
    let bestLocalSim = 0;

    for (let j = winStart; j <= winEnd; j++) {
      let bestPrev = 0;
      for (let d = 0; d < TRANS_PENALTY.length; d++) {
        const prevIdx = j - d;
        if (prevIdx < winStart) continue;
        const cand = this.scores[prevIdx] - TRANS_PENALTY[d];
        if (cand > bestPrev) bestPrev = cand;
      }

      if (j < center) {
        if (inRecovery) {
          const backDist = center - j;
          if (backDist >= 4 && backDist <= 40) {
            const skipCand = peakPrevScore - (0.22 + 0.003 * backDist);
            if (skipCand > bestPrev) bestPrev = skipCand;
          }
        }
      } else if (j > center) {
        const fwdDist = j - center;
        if (allowShortSkip && fwdDist >= 4 && fwdDist <= 28) {
          const skipCand = peakPrevScore - (0.24 + 0.004 * fwdDist);
          if (skipCand > bestPrev) bestPrev = skipCand;
        }
        if (allowBridge && this.refIsSilent[j] === 0 && fwdDist >= 4 && fwdDist <= maxFwdBridge) {
          const bridgePenalty = Math.max(0.08, 0.16 + 0.0016 * fwdDist - bridgeDiscount);
          const bridgeCand = peakPrevScore - bridgePenalty;
          if (bridgeCand > bestPrev) bestPrev = bridgeCand;
        }
      }

      let sim: number;
      if (this.refIsSilent[j] === 1) {
        sim = j >= center && j <= center + 4 ? 0.54 : 0.45;
      } else {
        const baseSim = computeBaseSim(j);
        sim = clamp01(baseSim + 0.14 * Math.min(liveOnset, this.refOnsets[j]));
      }
      let nextScore = GAMMA * bestPrev + (1 - GAMMA) * sim;
      if (applyPinDecay && j <= center + 2) {
        nextScore = Math.max(0, nextScore - pinDecay);
      }
      this.scratchScores[j] = nextScore;

      const backExtra = !inRecovery && j < this.cursorFrame ? 0.004 * (this.cursorFrame - j) : 0;
      const penalized = nextScore - 0.00045 * Math.abs(j - this.cursorFrame) - backExtra;
      if (penalized > bestPenalized) {
        bestPenalized = penalized;
        bestFrame = j;
        bestRawScore = nextScore;
        bestLocalSim = sim;
      }
    }

    // Write back updated window and zero stale mass outside window
    this.scores.fill(0, 0, winStart);
    for (let j = winStart; j <= winEnd; j++) {
      this.scores[j] = this.scratchScores[j];
    }
    if (winEnd + 1 < n) {
      this.scores.fill(0, winEnd + 1, n);
    }

    const confidence = clamp01(0.55 * bestRawScore + 0.45 * bestLocalSim);
    const canAdvance =
      confidence >= 0.48 || (nearEmptyGap && bestFrame > this.cursorFrame && confidence >= 0.42);

    if (canAdvance) {
      this.lowConfFrames = 0;
      this.lastActiveConfidence = confidence;
      const delta = bestFrame - this.cursorFrame;
      let effectiveDelta = delta;
      let maxFwdDelta = nearEmptyGap || inRecovery ? 72 : 10;

      if (!inRecovery && delta < -1.5) {
        this.backwardIntentFrames += 1;
        this.pendingFwdTarget = -1;
        this.pendingFwdFrames = 0;
        if (this.backwardIntentFrames >= 12) {
          this.backwardIntentFrames = 0;
          effectiveDelta = delta;
        } else {
          effectiveDelta = 0;
        }
      } else if (!inRecovery && delta < 0) {
        this.pendingFwdTarget = -1;
        this.pendingFwdFrames = 0;
        effectiveDelta = 0;
      } else {
        this.backwardIntentFrames = 0;
        // Disruptive forward jump confirmation guard (inspired by PianoScoreFollower-Web)
        if (!nearEmptyGap && !inRecovery && delta > 14) {
          if (this.pendingFwdTarget >= 0 && Math.abs(bestFrame - this.pendingFwdTarget) <= 10) {
            this.pendingFwdFrames += 1;
          } else {
            this.pendingFwdTarget = bestFrame;
            this.pendingFwdFrames = 1;
          }
          if (this.pendingFwdFrames < 3) {
            effectiveDelta = 0;
          } else {
            this.pendingFwdTarget = -1;
            this.pendingFwdFrames = 0;
            maxFwdDelta = 28;
          }
        } else {
          this.pendingFwdTarget = -1;
          this.pendingFwdFrames = 0;
        }
      }
      // Allow crisp forward catch-up across empty/missed measures while damping spikes
      const boundedDelta = Math.max(-22, Math.min(maxFwdDelta, effectiveDelta));
      const smoothing = Math.abs(boundedDelta) <= 4 ? 0.85 : 0.65;
      this.cursorFrame = Math.max(0, Math.min(n - 1, this.cursorFrame + boundedDelta * smoothing));
    } else {
      this.lowConfFrames += 1;
      if (this.lowConfFrames >= LOW_CONF_RECOVERY_FRAMES) {
        this.lastActiveConfidence = confidence;
      }
    }

    this.emitDtw(frame.tsMs, liveChroma, confidence, true, false, pack);
  }

  private emitDtw(
    tsMs: number,
    liveChroma: number[],
    confidence: number,
    isActiveAudio: boolean,
    isPedalHeld: boolean,
    pack: AlignmentPack
  ): void {
    const idx = Math.max(0, Math.min(pack.total_frames - 1, Math.round(this.cursorFrame)));
    const measureIndex = pack.frame_measures[idx] ?? 1;
    const beatOffset = pack.frame_beats[idx] ?? 0;
    const matchedPage = this.findPageForFrame(idx);
    const pageProgress = this.computeViewProgress(this.cursorFrame);

    const event: AlignmentEvent = {
      ts_ms: tsMs,
      measure_index: measureIndex,
      beat_offset: Number(beatOffset.toFixed(2)),
      confidence: Number(confidence.toFixed(2)),
      detected_chroma: liveChroma,
      global_frame: idx,
      matched_page: matchedPage,
    };

    this.listener.onAlignment(event, pageProgress, {
      followMode: 'dtw',
      isActiveAudio,
      isPedalHeld,
      totalMeasures: pack.total_measures,
      matchedPage,
      cursorFrame: idx,
      cursorFrameFloat: this.cursorFrame,
    });
  }

  private processFallbackFrame(frame: AudioFrame): void {
    const baseGate = SENSITIVITY_RMS_GATE[this.sensitivity];
    const active = frame.rms > baseGate * 1.15;
    if (!active) return;

    this.fallbackBeatOffset += 0.06;
    if (this.fallbackBeatOffset >= 4) {
      this.fallbackBeatOffset = 0;
      this.fallbackMeasureIndex += 1;
    }

    this.fallbackPageProgress = Math.min(1, this.fallbackPageProgress + 0.008);
    const confidence = Math.min(0.95, 0.5 + frame.rms * 4);
    const event: AlignmentEvent = {
      ts_ms: frame.tsMs,
      measure_index: this.fallbackMeasureIndex,
      beat_offset: Number(this.fallbackBeatOffset.toFixed(2)),
      confidence: Number(confidence.toFixed(2)),
      detected_chroma: frame.chroma,
      matched_page: this.currentPage,
    };

    this.listener.onAlignment(event, this.fallbackPageProgress, {
      followMode: 'energy_fallback',
      isActiveAudio: true,
      isPedalHeld: false,
      totalMeasures: 0,
      matchedPage: this.currentPage,
      cursorFrame: 0,
      cursorFrameFloat: 0,
    });
  }
}
