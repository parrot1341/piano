/**
 * Pure, DOM-free piano tuning calibration utilities adapted cleanly from
 * PianoScoreFollower-Web (BSD-3-Clause) calibration.js & dsp.js.
 *
 * Uses Harmonic Product Spectrum (HPS) with fundamental weighting,
 * subharmonic octave verification, parabolic peak refinement, and
 * Central-C median stabilization to measure overall acoustic piano offset in cents.
 */

export const NOTE_NAMES = [
  'C',
  'C#',
  'D',
  'D#',
  'E',
  'F',
  'F#',
  'G',
  'G#',
  'A',
  'A#',
  'B',
] as const;

export const TUNING_STORAGE_KEY = 'piano_tuning_cents_v1';

const C4_HZ = 261.6256;
const MIN_HZ = 27.0;
const MAX_HZ = 4200.0;
const HARMONICS = 4;
const FUNDAMENTAL_WEIGHT = 1.0;
const SPECTRUM_FLOOR_RATIO = 1e-4;
const MAX_SUBHARMONIC_DIVISOR = 4;
const SUBHARMONIC_ENERGY_RATIO = 0.12;
const SUBHARMONIC_MARGIN = 0.15;
const CONFIDENCE_PARTIALS = 16;
const PARTIAL_TOLERANCE_CENTS = 40;

const MIN_MIDI = 21;
const MAX_MIDI = 108;
const MIN_SOUND_LEVEL_DB = -58;
const MIN_CONFIDENCE_DISPLAY = 0.22;
const MIN_CONFIDENCE_REFERENCE = 0.45;
const REFERENCE_TOLERANCE_CENTS = 60;
const MAX_REFERENCE_SPREAD_CENTS = 45;
const REFERENCE_SAMPLES = 8;

function clamp(v: number, min: number, max: number): number {
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

export function midiFrequency(midi: number): number {
  return 440.0 * Math.pow(2, (midi - 69) / 12);
}

export function midiFromHz(hz: number): number {
  if (!Number.isFinite(hz) || hz <= 0) return -1;
  return Math.round(69 + 12 * Math.log2(hz / 440.0));
}

export function midiNoteName(midi: number): string {
  if (midi < 0 || !Number.isFinite(midi)) return '';
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
}

function medianOf(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return (sorted.length & 1) === 1
    ? sorted[mid]
    : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function describeOffset(cents: number): string {
  if (Math.abs(cents) < 4) {
    return '校准完成：音准很好，与标准音高（A440）基本一致';
  }
  if (cents > 0) {
    return `校准完成：钢琴整体偏高 +${cents.toFixed(1)} 音分，已自动补偿`;
  }
  return `校准完成：钢琴整体偏低 ${cents.toFixed(1)} 音分，已自动补偿`;
}

export interface PitchEstimate {
  frequencyHz: number;
  confidence: number;
}

/**
 * Estimate fundamental pitch (Hz) and harmonicity confidence [0, 1] from a
 * linear magnitude spectrum via Harmonic Product Spectrum (HPS).
 */
export function estimatePitchHps(
  magnitude: Float32Array,
  sampleRate: number,
  fftSize: number
): PitchEstimate {
  const limit = Math.min(magnitude.length, Math.floor(fftSize / 2));
  if (limit <= 4 || sampleRate <= 0 || fftSize <= 0) {
    return { frequencyHz: 0, confidence: 0 };
  }

  const minBin = Math.max(1, Math.floor((MIN_HZ * fftSize) / sampleRate));
  const maxBin = Math.min(
    Math.floor((MAX_HZ * fftSize) / sampleRate),
    Math.floor((limit - 1) / HARMONICS)
  );
  if (maxBin <= minBin) {
    return { frequencyHz: 0, confidence: 0 };
  }

  let peak = 0;
  for (let bin = 1; bin < limit; bin++) {
    if (magnitude[bin] > peak) peak = magnitude[bin];
  }
  if (peak <= 0) {
    return { frequencyHz: 0, confidence: 0 };
  }

  const floor = peak * SPECTRUM_FLOOR_RATIO;
  const logSpectrum = new Float32Array(limit);
  for (let b = 0; b < limit; b++) {
    logSpectrum[b] = Math.log(magnitude[b] + floor);
  }

  const hpsScore = (bin: number): number => {
    let score = logSpectrum[bin] * FUNDAMENTAL_WEIGHT;
    for (let h = 1; h <= HARMONICS; h++) {
      const idx = bin * h;
      if (idx >= limit) break;
      score += logSpectrum[idx];
    }
    return score;
  };

  let bestBin = minBin;
  let bestScore = hpsScore(minBin);
  for (let cand = minBin + 1; cand <= maxBin; cand++) {
    const score = hpsScore(cand);
    if (score > bestScore) {
      bestScore = score;
      bestBin = cand;
    }
  }

  let chosen = bestBin;
  for (let divisor = 2; divisor <= MAX_SUBHARMONIC_DIVISOR; divisor++) {
    const lower = Math.floor(bestBin / divisor);
    if (lower < minBin) continue;
    if (magnitude[lower] < peak * SUBHARMONIC_ENERGY_RATIO) continue;
    if (hpsScore(lower) >= bestScore - SUBHARMONIC_MARGIN) {
      chosen = lower;
    }
  }

  // Parabolic peak interpolation on the fundamental log-magnitude peak (avoids integer h*bin drift)
  let peakBin = chosen;
  if (chosen > 1 && chosen + 1 < limit) {
    if (logSpectrum[chosen - 1] > logSpectrum[peakBin]) peakBin = chosen - 1;
    if (logSpectrum[chosen + 1] > logSpectrum[peakBin]) peakBin = chosen + 1;
  }
  let refinedBin = peakBin;
  if (peakBin > 1 && peakBin + 1 < limit) {
    const left = logSpectrum[peakBin - 1];
    const center = logSpectrum[peakBin];
    const right = logSpectrum[peakBin + 1];
    const denom = left - 2 * center + right;
    if (Math.abs(denom) >= 1e-6) {
      refinedBin = peakBin + clamp((0.5 * (left - right)) / denom, -0.5, 0.5);
    }
  }

  const frequency = (refinedBin * sampleRate) / fftSize;
  if (frequency < MIN_HZ || frequency > MAX_HZ) {
    return { frequencyHz: 0, confidence: 0 };
  }

  // Compute harmonicity confidence across top local spectral peaks (avoid Hann shoulder bins)
  const topValues = new Float32Array(CONFIDENCE_PARTIALS);
  const topBins = new Int32Array(CONFIDENCE_PARTIALS);
  for (let bin = 1; bin + 1 < limit; bin++) {
    const val = magnitude[bin];
    if (val < magnitude[bin - 1] || val <= magnitude[bin + 1]) continue;
    if (val <= topValues[CONFIDENCE_PARTIALS - 1]) continue;
    let slot = CONFIDENCE_PARTIALS - 1;
    while (slot > 0 && topValues[slot - 1] < val) {
      topValues[slot] = topValues[slot - 1];
      topBins[slot] = topBins[slot - 1];
      slot--;
    }
    topValues[slot] = val;
    topBins[slot] = bin;
  }

  let totalEnergy = 0;
  let harmonicEnergy = 0;
  for (let s = 0; s < CONFIDENCE_PARTIALS; s++) {
    const v = topValues[s];
    if (v <= 0) continue;
    totalEnergy += v;
    const b = topBins[s];
    let peakPos = b;
    if (b > 1 && b + 1 < limit) {
      const left = logSpectrum[b - 1];
      const center = logSpectrum[b];
      const right = logSpectrum[b + 1];
      const denom = left - 2 * center + right;
      if (Math.abs(denom) >= 1e-6) {
        peakPos = b + clamp((0.5 * (left - right)) / denom, -0.5, 0.5);
      }
    }
    const freq = (peakPos * sampleRate) / fftSize;
    const ratio = freq / frequency;
    const nearest = Math.max(1, Math.round(ratio));
    const cents = 1200 * (Math.log(ratio / nearest) / Math.LN2);
    if (Math.abs(cents) <= PARTIAL_TOLERANCE_CENTS) {
      harmonicEnergy += v;
    }
  }

  const confidence = totalEnergy > 0 ? clamp(harmonicEnergy / totalEnergy, 0, 1) : 0;
  return { frequencyHz: frequency, confidence };
}

export type CalibrationPhase = 'idle' | 'awaiting' | 'ready';

export interface CalibrationState {
  phase: CalibrationPhase;
  offsetCents: number;
  hasCalibration: boolean;
  collected: number;
  referenceSamples: number;
  noteName: string;
  frequencyHz: number;
  correctedHz: number;
  centsDeviation: number;
  confidence: number;
  isSounding: boolean;
  message: string;
}

export class CentralCCalibrator {
  private readings: number[] = [];
  private state: CalibrationState;

  constructor(initialOffsetCents = 0) {
    const clamped = clamp(Number.isFinite(initialOffsetCents) ? initialOffsetCents : 0, -60, 60);
    this.state = {
      phase: 'idle',
      offsetCents: clamped,
      hasCalibration: clamped !== 0,
      collected: 0,
      referenceSamples: REFERENCE_SAMPLES,
      noteName: '',
      frequencyHz: 0,
      correctedHz: 0,
      centsDeviation: 0,
      confidence: 0,
      isSounding: false,
      message: '',
    };
  }

  public getState(): CalibrationState {
    return { ...this.state };
  }

  public start(): CalibrationState {
    this.readings = [];
    this.state = {
      ...this.state,
      phase: 'awaiting',
      collected: 0,
      isSounding: false,
      message: '请轻柔稳定地弹奏并按住中央 C（C4），等待采样完成',
    };
    return this.getState();
  }

  public stop(): CalibrationState {
    this.readings = [];
    this.state = {
      ...this.state,
      phase: this.state.hasCalibration ? 'ready' : 'idle',
      collected: 0,
      isSounding: false,
    };
    return this.getState();
  }

  public reset(): CalibrationState {
    this.readings = [];
    this.state = {
      phase: 'idle',
      offsetCents: 0,
      hasCalibration: false,
      collected: 0,
      referenceSamples: REFERENCE_SAMPLES,
      noteName: '',
      frequencyHz: 0,
      correctedHz: 0,
      centsDeviation: 0,
      confidence: 0,
      isSounding: false,
      message: '已重置为标准音高（0 音分 / A440）',
    };
    return this.getState();
  }

  public setManualOffset(cents: number): CalibrationState {
    const clamped = Math.round(clamp(Number.isFinite(cents) ? cents : 0, -60, 60) * 2) / 2;
    this.state = {
      ...this.state,
      offsetCents: clamped,
      hasCalibration: clamped !== 0,
      message: describeOffset(clamped),
    };
    return this.getState();
  }

  public onReading(
    levelDb: number,
    frequencyHz: number,
    confidence: number
  ): CalibrationState {
    const voiced =
      levelDb >= MIN_SOUND_LEVEL_DB &&
      frequencyHz > 0 &&
      confidence >= MIN_CONFIDENCE_DISPLAY;

    if (!voiced) {
      if (this.readings.length > 0 && this.state.phase === 'awaiting') {
        this.readings = [];
      }
      this.state = {
        ...this.state,
        isSounding: false,
        collected: this.readings.length,
      };
      return this.getState();
    }

    let phase = this.state.phase;
    let offsetCents = this.state.offsetCents;
    let hasCalibration = this.state.hasCalibration;
    let message = this.state.message;

    if (phase === 'awaiting') {
      const semitonesFromC4 = 12 * Math.log2(frequencyHz / C4_HZ);
      const nearestSemitone = Math.round(semitonesFromC4);
      const deviation = 100 * (semitonesFromC4 - nearestSemitone);
      const pitchClass = ((nearestSemitone % 12) + 12) % 12;
      const settled = confidence >= MIN_CONFIDENCE_REFERENCE;

      if (pitchClass === 0 && Math.abs(deviation) <= REFERENCE_TOLERANCE_CENTS && settled) {
        this.readings.push(deviation);
        if (this.readings.length >= REFERENCE_SAMPLES) {
          const minR = Math.min(...this.readings);
          const maxR = Math.max(...this.readings);
          if (maxR - minR <= MAX_REFERENCE_SPREAD_CENTS) {
            offsetCents = clamp(Math.round(medianOf(this.readings) * 2) / 2, -60, 60);
            hasCalibration = true;
            phase = 'ready';
            message = describeOffset(offsetCents);
            this.readings = [];
          } else {
            this.readings = [];
            message = '音高波动较大，请重新按住中央 C（C4）再试一次';
          }
        } else {
          message = `采样中央 C 中…（${this.readings.length}/${REFERENCE_SAMPLES}）`;
        }
      } else if (settled) {
        this.readings = [];
        const detected = midiNoteName(midiFromHz(frequencyHz));
        message = `检测到 ${detected}，请弹奏键盘正中间的中央 C（C4）`;
      }
    }

    const correctedHz = frequencyHz / Math.pow(2, offsetCents / 1200);
    const midi = midiFromHz(correctedHz);
    if (midi < MIN_MIDI || midi > MAX_MIDI) {
      this.state = {
        ...this.state,
        phase,
        offsetCents,
        hasCalibration,
        isSounding: true,
        collected: this.readings.length,
        frequencyHz,
        correctedHz,
        confidence,
        message: '检测到超出钢琴键范围的频率，请重新弹奏',
      };
      return this.getState();
    }

    const centsDeviation = 1200 * Math.log2(correctedHz / midiFrequency(midi));
    this.state = {
      phase,
      offsetCents,
      hasCalibration,
      collected: this.readings.length,
      referenceSamples: REFERENCE_SAMPLES,
      noteName: midiNoteName(midi),
      frequencyHz,
      correctedHz,
      centsDeviation,
      confidence,
      isSounding: true,
      message,
    };
    return this.getState();
  }
}

export function loadStoredTuningCents(): number {
  try {
    const raw = localStorage.getItem(TUNING_STORAGE_KEY);
    if (raw === null) return 0;
    const val = Number(raw);
    if (!Number.isFinite(val)) return 0;
    return Math.round(clamp(val, -60, 60) * 2) / 2;
  } catch {
    return 0;
  }
}

export function saveStoredTuningCents(cents: number): number {
  const clamped = Math.round(clamp(Number.isFinite(cents) ? cents : 0, -60, 60) * 2) / 2;
  try {
    localStorage.setItem(TUNING_STORAGE_KEY, String(clamped));
  } catch {
    // ignore storage quota errors
  }
  return clamped;
}
