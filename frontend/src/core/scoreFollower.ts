import { AlignmentEvent, AudioFrame } from './types';

export interface ScoreFollowerListener {
  onAlignment: (event: AlignmentEvent, pageProgress: number) => void;
}

/**
 * Abstract interface for real-time acoustic piano score following.
 *
 * Phase 1: Emits structured AlignmentEvent frames using live audio energy
 *          as a safe placeholder so the UI, PageTurner, and session logging
 *          can be validated end-to-end on iPad.
 * Phase 2: Plug in 12-dim Chroma + Online DTW (OLTW) alignment against the
 *          score's align_pack JSON without changing any UI or API code.
 */
export class ScoreFollower {
  private isListening = false;
  private measureIndex = 0;
  private beatOffset = 0;
  private simulatedPageProgress = 0;
  private listener: ScoreFollowerListener;

  constructor(listener: ScoreFollowerListener) {
    this.listener = listener;
  }

  public start(initialPageProgress = 0): void {
    this.isListening = true;
    this.simulatedPageProgress = initialPageProgress;
  }

  public stop(): void {
    this.isListening = false;
  }

  public resetProgress(): void {
    this.measureIndex = 0;
    this.beatOffset = 0;
    this.simulatedPageProgress = 0;
  }

  /**
   * Process an incoming audio frame (extracted by Web AudioWorklet now,
   * or AVAudioEngine in a future native iOS/iPadOS client).
   */
  public pushAudioFrame(frame: AudioFrame): void {
    if (!this.isListening) return;

    // Subtle energy gate tuned for acoustic piano room noise floor
    const active = frame.rms > 0.025;
    if (!active) return;

    this.beatOffset += 0.06;
    if (this.beatOffset >= 4) {
      this.beatOffset = 0;
      this.measureIndex += 1;
    }

    // Placeholder progression while Phase 2 OLTW Chroma template matching is wired up
    this.simulatedPageProgress = Math.min(1, this.simulatedPageProgress + 0.008);

    const confidence = Math.min(0.95, 0.5 + frame.rms * 4);
    const event: AlignmentEvent = {
      ts_ms: frame.tsMs,
      measure_index: this.measureIndex,
      beat_offset: Number(this.beatOffset.toFixed(2)),
      confidence: Number(confidence.toFixed(2)),
      detected_chroma: frame.chroma,
    };

    this.listener.onAlignment(event, this.simulatedPageProgress);
  }
}
