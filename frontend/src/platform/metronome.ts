import { MetronomeBeatEvent, MetronomeSetting } from '../core/types';

const LOOKAHEAD_SEC = 0.12;
const SCHEDULER_INTERVAL_MS = 25;

export const DEFAULT_METRONOME_SETTING: MetronomeSetting = {
  bpm: 90,
  time_sig_num: 4,
  time_sig_den: 4,
  count_in_bars: 1,
  metronome_mode: 'count_in_then_visual',
};

/**
 * Web Audio API lookahead scheduler metronome.
 * Zero external audio assets — synthesized crisp clicks work fully offline on iPad Safari.
 */
export class SmartMetronome {
  private ctx: AudioContext | null = null;
  private timerId: number | null = null;
  private visualTimers: Set<number> = new Set();
  private running = false;
  private config: MetronomeSetting = { ...DEFAULT_METRONOME_SETTING };
  private nextNoteTime = 0;
  private totalBeatIndex = 0;
  private seq = 0;
  private tapTimestamps: number[] = [];
  private onBeat: ((ev: MetronomeBeatEvent) => void) | null = null;

  constructor(onBeat?: (ev: MetronomeBeatEvent) => void) {
    this.onBeat = onBeat ?? null;
  }

  setOnBeat(cb: ((ev: MetronomeBeatEvent) => void) | null): void {
    this.onBeat = cb;
  }

  isRunning(): boolean {
    return this.running;
  }

  private ensureAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return null;
      this.ctx = new Ctx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private getBeatsPerBar(): number {
    return Math.max(2, this.config.time_sig_num);
  }

  private getSecondsPerBeat(): number {
    const bpm = Math.max(30, Math.min(240, this.config.bpm));
    // For 6/8 keep user-facing BPM intuitive as eighth/pulse clicks or dotted feel: treat bpm as click rate
    return 60.0 / bpm;
  }

  private scheduleClick(time: number, isDownbeat: boolean, isCountIn: boolean): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    const freq = isCountIn
      ? isDownbeat
        ? 1320
        : 880
      : isDownbeat
        ? 1046
        : 740;
    const peak = isDownbeat ? 0.34 : 0.2;
    osc.frequency.setValueAtTime(freq, time);
    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.exponentialRampToValueAtTime(peak, time + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.055);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(time);
    osc.stop(time + 0.065);
  }

  private schedulerTick(): void {
    if (!this.running || !this.ctx) return;
    const now = this.ctx.currentTime;
    const beatsPerBar = this.getBeatsPerBar();
    const countInTotalBeats = Math.max(0, this.config.count_in_bars) * beatsPerBar;

    while (this.nextNoteTime < now + LOOKAHEAD_SEC) {
      const idx = this.totalBeatIndex;
      const beatInBar = idx % beatsPerBar;
      const isDownbeat = beatInBar === 0;
      const isCountIn = idx < countInTotalBeats;
      const shouldPlayAudio =
        this.config.metronome_mode === 'audio_visual' ||
        (this.config.metronome_mode === 'count_in_then_visual' && isCountIn);

      if (shouldPlayAudio) {
        this.scheduleClick(this.nextNoteTime, isDownbeat, isCountIn);
      }

      const delayMs = Math.max(0, Math.round((this.nextNoteTime - this.ctx.currentTime) * 1000));
      const seqNum = ++this.seq;
      const ev: MetronomeBeatEvent = {
        beatIndex: idx,
        beatInBar,
        beatsPerBar,
        isDownbeat,
        isCountIn,
        audioPlayed: shouldPlayAudio,
        seq: seqNum,
      };
      const tid = window.setTimeout(() => {
        this.visualTimers.delete(tid);
        if (this.running) {
          this.onBeat?.(ev);
        }
      }, delayMs);
      this.visualTimers.add(tid);

      this.nextNoteTime += this.getSecondsPerBeat();
      this.totalBeatIndex += 1;
    }
  }

  start(config?: MetronomeSetting): void {
    if (config) {
      this.config = { ...config };
    }
    const ctx = this.ensureAudioContext();
    if (!ctx) return;
    this.stop();
    this.running = true;
    this.totalBeatIndex = 0;
    this.nextNoteTime = ctx.currentTime + 0.05;
    this.schedulerTick();
    this.timerId = window.setInterval(() => this.schedulerTick(), SCHEDULER_INTERVAL_MS);
  }

  updateConfig(config: MetronomeSetting): void {
    this.config = { ...config };
  }

  stop(): void {
    this.running = false;
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.visualTimers.forEach((tid) => window.clearTimeout(tid));
    this.visualTimers.clear();
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  recordTap(nowMs = performance.now()): number | null {
    const prev = this.tapTimestamps[this.tapTimestamps.length - 1];
    if (prev !== undefined && nowMs - prev > 2500) {
      this.tapTimestamps = [nowMs];
      return null;
    }
    this.tapTimestamps.push(nowMs);
    if (this.tapTimestamps.length > 5) {
      this.tapTimestamps = this.tapTimestamps.slice(-5);
    }
    if (this.tapTimestamps.length < 2) return null;
    let sum = 0;
    for (let i = 1; i < this.tapTimestamps.length; i += 1) {
      sum += this.tapTimestamps[i] - this.tapTimestamps[i - 1];
    }
    const avgMs = sum / (this.tapTimestamps.length - 1);
    if (avgMs <= 0) return null;
    const bpm = Math.round(60000 / avgMs);
    return Math.max(30, Math.min(240, bpm));
  }
}
