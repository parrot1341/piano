import { HalfPageView, TurnMode } from './types';

export interface PageTurnDecision {
  nextPage: number;
  reason: 'none' | 'advance' | 'retreat';
  preTurnNextHalf: boolean;
}

export interface PageTurnerConfig {
  /** Confidence threshold required to auto-turn (0..1) */
  minConfidence: number;
  /** Cooldown period in ms to prevent accidental double-turns */
  cooldownMs: number;
  /** Progress inside a page (0..1) when anticipatory half-page turn triggers */
  halfTurnThreshold: number;
  /** Progress inside a page (0..1) when full/spread turn triggers */
  fullTurnThreshold: number;
}

export const DEFAULT_TURNER_CONFIG: PageTurnerConfig = {
  minConfidence: 0.65,
  cooldownMs: 2500,
  halfTurnThreshold: 0.68,
  fullTurnThreshold: 0.92,
};

/**
 * Pure, DOM-free page turn state machine.
 * Reusable in Web PWA, Capacitor, or Swift (via port/spec).
 */
export class PageTurner {
  private lastTurnAt = 0;
  private config: PageTurnerConfig;

  constructor(config: Partial<PageTurnerConfig> = {}) {
    this.config = { ...DEFAULT_TURNER_CONFIG, ...config };
  }

  public resetCooldown(): void {
    this.lastTurnAt = 0;
  }

  public evaluate(params: {
    currentPage: number;
    totalPages: number;
    pageProgress: number;
    confidence: number;
    mode: TurnMode;
    nowMs: number;
  }): PageTurnDecision {
    const { currentPage, totalPages, pageProgress, confidence, mode, nowMs } = params;

    if (totalPages <= 1 || currentPage >= totalPages) {
      return { nextPage: currentPage, reason: 'none', preTurnNextHalf: false };
    }

    if (confidence < this.config.minConfidence) {
      return { nextPage: currentPage, reason: 'none', preTurnNextHalf: false };
    }

    const preTurnNextHalf =
      mode === 'half' &&
      pageProgress >= this.config.halfTurnThreshold &&
      pageProgress < this.config.fullTurnThreshold;

    const withinCooldown = nowMs - this.lastTurnAt < this.config.cooldownMs;

    if (pageProgress >= this.config.fullTurnThreshold && !withinCooldown) {
      this.lastTurnAt = nowMs;
      const step = mode === 'spread' ? 2 : 1;
      const nextPage = Math.min(currentPage + step, totalPages);
      return { nextPage, reason: 'advance', preTurnNextHalf: false };
    }

    return { nextPage: currentPage, reason: 'none', preTurnNextHalf };
  }

  public static computeHalfPageView(
    currentPage: number,
    totalPages: number,
    preTurnNextHalf: boolean,
    splitRatio = 0.5
  ): HalfPageView {
    if (preTurnNextHalf && currentPage < totalPages) {
      return {
        topPage: currentPage + 1,
        bottomPage: currentPage,
        isPreTurned: true,
        splitRatio,
      };
    }
    return {
      topPage: currentPage,
      bottomPage: currentPage,
      isPreTurned: false,
      splitRatio,
    };
  }
}

export interface TapTurnParams {
  turnMode: TurnMode;
  x: number;
  y: number;
  width: number;
  height: number;
  edgeZonePx?: number;
}

/**
 * Resolve manual tap-to-turn direction:
 * - single / spread mode:
 *   - portrait (height > width): top half = prev, bottom half = next
 *   - landscape (width >= height): left half = prev, right half = next
 * - half mode: keep left/right edge tap zones so central score stays uncluttered
 */
export function resolveTapTurnDirection(params: TapTurnParams): 'prev' | 'next' | null {
  const { turnMode, x, y, width, height, edgeZonePx = 64 } = params;
  if (width <= 0 || height <= 0) return null;

  if (turnMode === 'single' || turnMode === 'spread') {
    const isPortrait = height > width;
    if (isPortrait) {
      return y < height / 2 ? 'prev' : 'next';
    }
    return x < width / 2 ? 'prev' : 'next';
  }

  if (x <= edgeZonePx) return 'prev';
  if (x >= width - edgeZonePx) return 'next';
  return null;
}
