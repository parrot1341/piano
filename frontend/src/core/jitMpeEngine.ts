/**
 * Pure TypeScript, zero-dependency streaming inference engine for
 * JIT-MPE System S (MIT License, Yoshiyuki Kobayashi 2026).
 *
 * Exact mathematical parity with Frieve-A/jit-mpe:
 * - frontend.py (causal asymmetric 2-window log-frequency filterbank, tuning-compensated)
 * - models.py   (8-layer causal separable conv stem + harmonic gather + interval agg + LayerNorm + GRU + 5 presence & 3 onset heads)
 * - weights.py  (per-register calibration biases centered at logit 0 / prob 0.5)
 */

export const JIT_MPE_NOTES = 88;
export const JIT_MPE_LOWEST_MIDI = 21;
const BANDS = 300;
const BINS_PER_SEMITONE = 3;
const HIGHEST_MIDI = 120;
const GAIN = 1e4;

const CHANNELS_STEM = 24;
const NOTE_DIM = 64;
const INTERVAL_RANK = 16;
const NUM_DELAYS = 5; // [0, 1, 2, 4, 8]
const NUM_ONSET_DELAYS = 3; // [1, 2, 4]
const DILATIONS = [1, 1, 2, 4, 8, 16, 32, 64] as const;
const HARMONICS = [0.5, 1, 1.5, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16] as const;
const HARMONIC_BANDS = HARMONICS.map((h) => 1 + Math.floor(36 * Math.log2(h) + 0.5));
const INTERVAL_OFFSETS = [0, 1, -1, 2, -2, 5, -5, 7, -7, 12, -12, 19, -19, 24, -24] as const;
const ASYM_WINDOWS: ReadonlyArray<{ ms: number; fallMs: number }> = [
  { ms: 4096 / 48, fallMs: 10 },
  { ms: 16384 / 48, fallMs: 20 },
];

export interface SafetensorEntry {
  shape: number[];
  data: Float32Array;
}

export interface JitMpeCalibration {
  delays: number[];
  global: number[];
  registers: Record<string, number[]>;
}

export interface JitMpeFrameOutput {
  /** Low-latency blended 88-key presence probabilities [0..1] (0.40 * d0 + 0.60 * d1) */
  pitchProbs: Float32Array;
  /** Per-key 20 ms onset probability head [0..1] (d=1) */
  onsetProbs: Float32Array;
  /** Raw calibrated probabilities per delay head for diagnostics/tests */
  presenceD0: Float32Array;
  presenceD1: Float32Array;
  presenceD2: Float32Array;
  /** 12-dim L2-normalized pitch class profile folded from pitchProbs */
  chroma: number[];
  /** Scalar onset strength (max of onsetProbs) */
  onset: number;
  /** Frame RMS energy over the 20 ms hop */
  rms: number;
  /** Wall-clock inference time (frontend + neural step) in milliseconds */
  inferMs: number;
}

function sigmoid(x: number): number {
  if (x >= 18) return 1;
  if (x <= -18) return 0;
  return 1 / (1 + Math.exp(-x));
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function midiHz(midi: number): number {
  return 440.0 * Math.pow(2.0, (midi - 69.0) / 12.0);
}

/**
 * Parse a SafeTensors binary buffer containing F32 weights.
 * Skips __metadata__ and unused_* tensors cleanly.
 */
export function parseSafetensors(buffer: ArrayBuffer): Map<string, SafetensorEntry> {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < 8) {
    throw new Error('SafeTensors 文件过短');
  }
  const view = new DataView(buffer);
  const headerLenLo = view.getUint32(0, true);
  const headerLenHi = view.getUint32(4, true);
  const headerLen = headerLenLo + headerLenHi * 4294967296;
  if (headerLen <= 0 || 8 + headerLen > bytes.byteLength) {
    throw new Error('SafeTensors 头部长度无效');
  }
  const headerJson = new TextDecoder('utf-8').decode(bytes.subarray(8, 8 + headerLen));
  const header = JSON.parse(headerJson) as Record<
    string,
    { dtype?: string; shape?: number[]; data_offsets?: [number, number] }
  >;
  const dataBase = 8 + headerLen;
  const result = new Map<string, SafetensorEntry>();

  for (const [name, info] of Object.entries(header)) {
    if (name === '__metadata__' || name.includes('unused')) continue;
    if (!info || info.dtype !== 'F32' || !Array.isArray(info.shape) || !Array.isArray(info.data_offsets)) {
      throw new Error(`不支持的张量格式: ${name}`);
    }
    const [start, end] = info.data_offsets;
    const byteStart = dataBase + start;
    const byteEnd = dataBase + end;
    if (byteStart < dataBase || byteEnd > bytes.byteLength || (byteEnd - byteStart) % 4 !== 0) {
      throw new Error(`张量偏移越界: ${name}`);
    }
    // Slice to guarantee 4-byte alignment across all JS engines (incl. Safari/WebKit)
    const copy = buffer.slice(byteStart, byteEnd);
    result.set(name, {
      shape: info.shape.slice(),
      data: new Float32Array(copy),
    });
  }
  return result;
}

/**
 * Build [88 * 5] float32 register-calibrated decision biases matching weights.py.
 */
export function buildCalibrationBias(cal: JitMpeCalibration): Float32Array {
  const out = new Float32Array(JIT_MPE_NOTES * NUM_DELAYS);
  const regs: Array<[string, number, number]> = [
    ['21-47', 0, 27],
    ['48-71', 27, 51],
    ['72-91', 51, 71],
  ];
  for (let n = 0; n < JIT_MPE_NOTES; n++) {
    for (let d = 0; d < NUM_DELAYS; d++) {
      out[n * NUM_DELAYS + d] = cal.global[d] ?? 0;
    }
  }
  for (const [key, lo, hi] of regs) {
    const vec = cal.registers?.[key];
    if (!vec) continue;
    for (let n = lo; n < hi; n++) {
      for (let d = 0; d < NUM_DELAYS; d++) {
        out[n * NUM_DELAYS + d] = vec[d] ?? 0;
      }
    }
  }
  return out;
}

/**
 * Precomputed radix-2 real FFT magnitude calculator using a packed N/2-point complex FFT.
 * Zero allocations during transform().
 */
class PackedRealFFT {
  public readonly size: number;
  private readonly half: number;
  private readonly bitRev: Int32Array;
  private readonly stageCos: Float32Array;
  private readonly stageSin: Float32Array;
  private readonly unpackCos: Float32Array;
  private readonly unpackSin: Float32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  public readonly mag: Float32Array;

  constructor(size: number) {
    if (size < 4 || (size & (size - 1)) !== 0) {
      throw new Error(`FFT size must be power of 2 >= 4, got ${size}`);
    }
    this.size = size;
    const m = size >> 1;
    this.half = m;
    this.re = new Float32Array(m);
    this.im = new Float32Array(m);
    this.mag = new Float32Array(m + 1);

    // Bit-reversal table for size m
    this.bitRev = new Int32Array(m);
    let bits = 0;
    while ((1 << bits) < m) bits++;
    for (let i = 0; i < m; i++) {
      let x = i;
      let rev = 0;
      for (let b = 0; b < bits; b++) {
        rev = (rev << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = rev;
    }

    // Complex FFT twiddle table stored sequentially by stage size (halfStep = 1, 2, 4, ...)
    this.stageCos = new Float32Array(m - 1);
    this.stageSin = new Float32Array(m - 1);
    let offset = 0;
    for (let step = 1; step < m; step <<= 1) {
      const ang = -Math.PI / step;
      for (let k = 0; k < step; k++) {
        this.stageCos[offset + k] = Math.cos(ang * k);
        this.stageSin[offset + k] = Math.sin(ang * k);
      }
      offset += step;
    }

    // Real-unpack twiddles W_N^k for k = 0..m/2
    const quarter = m >> 1;
    this.unpackCos = new Float32Array(quarter + 1);
    this.unpackSin = new Float32Array(quarter + 1);
    for (let k = 0; k <= quarter; k++) {
      const ang = (-2 * Math.PI * k) / size;
      this.unpackCos[k] = Math.cos(ang);
      this.unpackSin[k] = Math.sin(ang);
    }
  }

  public magnitudeFromWindowed(
    ring: Float32Array,
    ringSize: number,
    ringWritePos: number,
    window: Float32Array
  ): Float32Array {
    const m = this.half;
    const re = this.re;
    const im = this.im;
    const bitRev = this.bitRev;
    const winLen = window.length;
    const start = (ringWritePos - winLen + ringSize) % ringSize;

    // Pack real signal x[0..size-1] into m complex bins with bit-reversal on write
    const halfWin = winLen >> 1;
    for (let k = 0; k < m; k++) {
      const i0 = k << 1;
      let v0 = 0;
      let v1 = 0;
      if (k < halfWin) {
        let p0 = start + i0;
        if (p0 >= ringSize) p0 -= ringSize;
        v0 = ring[p0] * window[i0];
        let p1 = p0 + 1;
        if (p1 >= ringSize) p1 -= ringSize;
        v1 = ring[p1] * window[i0 + 1];
      } else if (i0 < winLen) {
        let p0 = start + i0;
        if (p0 >= ringSize) p0 -= ringSize;
        v0 = ring[p0] * window[i0];
      }
      const rIdx = bitRev[k];
      re[rIdx] = v0;
      im[rIdx] = v1;
    }

    // Iterative radix-2 Cooley-Tukey FFT on m complex bins
    const stageCos = this.stageCos;
    const stageSin = this.stageSin;
    let twOffset = 0;
    for (let step = 1; step < m; step <<= 1) {
      const jump = step << 1;
      for (let group = 0; group < m; group += jump) {
        for (let k = 0; k < step; k++) {
          const iTop = group + k;
          const iBot = iTop + step;
          const wr = stageCos[twOffset + k];
          const wi = stageSin[twOffset + k];
          const br = re[iBot];
          const bi = im[iBot];
          const tr = wr * br - wi * bi;
          const ti = wr * bi + wi * br;
          const ar = re[iTop];
          const ai = im[iTop];
          re[iTop] = ar + tr;
          im[iTop] = ai + ti;
          re[iBot] = ar - tr;
          im[iBot] = ai - ti;
        }
      }
      twOffset += step;
    }

    // Unpack real FFT magnitudes
    const mag = this.mag;
    const r0 = re[0];
    const i0 = im[0];
    mag[0] = Math.abs(r0 + i0);
    mag[m] = Math.abs(r0 - i0);

    const quarter = m >> 1;
    const uCos = this.unpackCos;
    const uSin = this.unpackSin;
    for (let k = 1; k < quarter; k++) {
      const nk = m - k;
      const rk = re[k];
      const ik = im[k];
      const rnk = re[nk];
      const ink = im[nk];
      const xer = 0.5 * (rk + rnk);
      const xei = 0.5 * (ik - ink);
      const xor = 0.5 * (ik + ink);
      const xoi = -0.5 * (rk - rnk);
      const wr = uCos[k];
      const wi = uSin[k];
      const tr = wr * xor - wi * xoi;
      const ti = wr * xoi + wi * xor;
      mag[k] = Math.hypot(xer + tr, xei + ti);
      mag[nk] = Math.hypot(xer - tr, xei - ti);
    }
    // Center bin k = m / 2
    mag[quarter] = Math.hypot(re[quarter], im[quarter]);
    return mag;
  }
}

interface SparseFilterbank {
  rowStart: Int32Array;
  colIdx: Int32Array;
  colWeight: Float32Array;
}

function buildLogFreqBank(nfft: number, sampleRate: number, tuningCents: number): SparseFilterbank {
  const numBins = (nfft >> 1) + 1;
  const df = sampleRate / nfft;
  const rowStart = new Int32Array(BANDS + 1);
  const idxList: number[] = [];
  const weightList: number[] = [];
  const shiftSemitones = tuningCents / 100.0;

  for (let k = 0; k < BANDS; k++) {
    rowStart[k] = idxList.length;
    const centreMidi =
      JIT_MPE_LOWEST_MIDI + (k - (BINS_PER_SEMITONE - 1) / 2) / BINS_PER_SEMITONE + shiftSemitones;
    const fc = midiHz(centreMidi);
    const fl = midiHz(centreMidi - 1.0 / BINS_PER_SEMITONE);
    const fh = midiHz(centreMidi + 1.0 / BINS_PER_SEMITONE);

    if ((fh - fl) * 0.5 > df) {
      const bLo = Math.max(0, Math.ceil(fl / df));
      const bHi = Math.min(numBins - 1, Math.floor(fh / df));
      let triSum = 0;
      const tmpIdx: number[] = [];
      const tmpW: number[] = [];
      for (let b = bLo; b <= bHi; b++) {
        const fb = b * df;
        const w = Math.min((fb - fl) / (fc - fl), (fh - fb) / (fh - fc));
        if (w > 0) {
          tmpIdx.push(b);
          tmpW.push(w);
          triSum += w;
        }
      }
      if (triSum > 0) {
        for (let t = 0; t < tmpIdx.length; t++) {
          idxList.push(tmpIdx[t]);
          weightList.push(tmpW[t] / triSum);
        }
        continue;
      }
    }
    const j = fc / df;
    const j0 = Math.floor(j);
    const frac = j - j0;
    if (j0 >= 0 && j0 < numBins) {
      idxList.push(j0);
      weightList.push(1 - frac);
    }
    if (j0 + 1 >= 0 && j0 + 1 < numBins) {
      idxList.push(j0 + 1);
      weightList.push(frac);
    }
  }
  rowStart[BANDS] = idxList.length;
  return {
    rowStart,
    colIdx: Int32Array.from(idxList),
    colWeight: Float32Array.from(weightList),
  };
}

function makeAsymWindow(ms: number, fallMs: number, sampleRate: number): Float32Array {
  const n = Math.max(8, Math.round((ms * sampleRate) / 1000.0));
  const nf = Math.max(1, Math.min(n - 1, Math.round((fallMs * sampleRate) / 1000.0)));
  const nr = n - nf;
  const w = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < nr; i++) {
    const val = 0.5 * (1 - Math.cos((Math.PI * (i + 0.5)) / nr));
    w[i] = val;
    sum += val;
  }
  for (let i = 0; i < nf; i++) {
    const val = 0.5 * (1 + Math.cos((Math.PI * (i + 0.5)) / nf));
    w[nr + i] = val;
    sum += val;
  }
  const inv = sum > 0 ? 1 / sum : 1;
  for (let i = 0; i < n; i++) w[i] *= inv;
  return w;
}

export class JitMpeFrontend {
  public readonly sampleRate: number;
  public readonly hopSamples: number;
  public readonly maxWindowLen: number;
  private tuningCents = 0;

  private readonly windows: Float32Array[];
  private readonly ffts: PackedRealFFT[];
  private banks: SparseFilterbank[];
  private readonly ring: Float32Array;
  private ringPos = 0;
  private samplesSinceHop = 0;
  private lastHopSumSq = 0;
  private readonly featuresOut = new Float32Array(2 * BANDS);

  constructor(sampleRate: number, tuningCents = 0) {
    this.sampleRate = sampleRate;
    this.hopSamples = Math.max(1, Math.round(0.020 * sampleRate));
    this.tuningCents = tuningCents;
    this.windows = ASYM_WINDOWS.map((spec) => makeAsymWindow(spec.ms, spec.fallMs, sampleRate));
    this.ffts = this.windows.map((win) => new PackedRealFFT(nextPow2(win.length)));
    this.banks = this.ffts.map((fft) => buildLogFreqBank(fft.size, sampleRate, tuningCents));
    this.maxWindowLen = Math.max(...this.windows.map((w) => w.length));
    this.ring = new Float32Array(this.maxWindowLen);
  }

  public setTuningCents(cents: number): void {
    const clamped = Math.max(-60, Math.min(60, Number.isFinite(cents) ? cents : 0));
    if (Math.abs(clamped - this.tuningCents) < 0.05) return;
    this.tuningCents = clamped;
    this.banks = this.ffts.map((fft) => buildLogFreqBank(fft.size, this.sampleRate, clamped));
  }

  public reset(): void {
    this.ring.fill(0);
    this.ringPos = 0;
    this.samplesSinceHop = 0;
    this.lastHopSumSq = 0;
  }

  public pushSample(sample: number): { features: Float32Array; rms: number } | null {
    this.ring[this.ringPos] = sample;
    this.ringPos += 1;
    if (this.ringPos >= this.maxWindowLen) this.ringPos = 0;
    this.lastHopSumSq += sample * sample;
    this.samplesSinceHop += 1;
    if (this.samplesSinceHop < this.hopSamples) {
      return null;
    }
    const rms = Math.sqrt(this.lastHopSumSq / this.samplesSinceHop);
    this.samplesSinceHop = 0;
    this.lastHopSumSq = 0;
    return { features: this.computeFeatures(), rms };
  }

  public computeFeatures(): Float32Array {
    const out = this.featuresOut;
    for (let wIdx = 0; wIdx < 2; wIdx++) {
      const mag = this.ffts[wIdx].magnitudeFromWindowed(
        this.ring,
        this.maxWindowLen,
        this.ringPos,
        this.windows[wIdx]
      );
      const bank = this.banks[wIdx];
      const rowStart = bank.rowStart;
      const colIdx = bank.colIdx;
      const colWeight = bank.colWeight;
      const base = wIdx * BANDS;
      for (let k = 0; k < BANDS; k++) {
        let sum = 0;
        const p0 = rowStart[k];
        const p1 = rowStart[k + 1];
        for (let p = p0; p < p1; p++) {
          sum += mag[colIdx[p]] * colWeight[p];
        }
        out[base + k] = Math.log1p(GAIN * sum);
      }
    }
    return out;
  }
}

function requireTensor(tensors: Map<string, SafetensorEntry>, name: string): Float32Array {
  const entry = tensors.get(name);
  if (!entry) {
    throw new Error(`JIT-MPE 权重缺少张量: ${name}`);
  }
  return entry.data;
}

interface JitMpeWasmExports {
  memory: WebAssembly.Memory;
  reset: () => void;
  step: () => void;
  ptr_features: () => number;
  ptr_affine_mean: () => number;
  ptr_affine_inv_std: () => number;
  ptr_l0_w: () => number;
  ptr_l0_b: () => number;
  ptr_dw_w: () => number;
  ptr_dw_b: () => number;
  ptr_pw_w: () => number;
  ptr_pw_b: () => number;
  ptr_gather_w: () => number;
  ptr_gather_b: () => number;
  ptr_note_b: () => number;
  ptr_interval_w: () => number;
  ptr_interval_b: () => number;
  ptr_interval_out_w: () => number;
  ptr_interval_out_b: () => number;
  ptr_norm_w: () => number;
  ptr_norm_b: () => number;
  ptr_gru_wih: () => number;
  ptr_gru_whh: () => number;
  ptr_gru_bih: () => number;
  ptr_gru_bhh: () => number;
  ptr_presence_w: () => number;
  ptr_presence_b_global: () => number;
  ptr_presence_b_note: () => number;
  ptr_cal_bias: () => number;
  ptr_onset_w: () => number;
  ptr_onset_b: () => number;
  ptr_out_pitch: () => number;
  ptr_out_onset: () => number;
  ptr_out_p0: () => number;
  ptr_out_p1: () => number;
  ptr_out_p2: () => number;
}

export class JitMpeEngine {
  public readonly frontend: JitMpeFrontend;
  public readonly backend: 'wasm-simd' | 'js';

  // Optional WASM SIMD backend state
  private readonly wasm: JitMpeWasmExports | null;
  private readonly wasmFeatures: Float32Array | null;
  private readonly wasmOutPitch: Float32Array | null;
  private readonly wasmOutOnset: Float32Array | null;
  private readonly wasmOutP0: Float32Array | null;
  private readonly wasmOutP1: Float32Array | null;
  private readonly wasmOutP2: Float32Array | null;

  // Affine params
  private readonly affineMean: Float32Array;
  private readonly affineInvStd: Float32Array;

  // Conv layer 0: [24, 2, 3, 7] + [24]
  private readonly l0Weight: Float32Array;
  private readonly l0Bias: Float32Array;

  // Separable conv layers 1..7 (pre-transposed dw for band-major access)
  private readonly dwWeights: Float32Array[]; // each [24, 3, 7]
  private readonly dwBiases: Float32Array[];
  private readonly pwWeights: Float32Array[]; // each [24, 24]
  private readonly pwBiases: Float32Array[];

  // Harmonic gather & interval aggregation & LayerNorm
  private readonly gatherWeight: Float32Array; // [18, 24, 64]
  private readonly gatherBias: Float32Array; // [64]
  private readonly noteBias: Float32Array; // [88, 64]
  private readonly intervalWeight: Float32Array; // [15, 64, 16]
  private readonly intervalBias: Float32Array; // [16]
  private readonly intervalOutWeight: Float32Array; // [64, 16]
  private readonly intervalOutBias: Float32Array; // [64]
  private readonly normWeight: Float32Array; // [64]
  private readonly normBias: Float32Array; // [64]

  // Shared GRU(64 -> 64)
  private readonly gruWih: Float32Array; // [192, 64]
  private readonly gruWhh: Float32Array; // [192, 64]
  private readonly gruBih: Float32Array; // [192]
  private readonly gruBhh: Float32Array; // [192]

  // Output heads
  private readonly presenceW: Float32Array; // [5, 64]
  private readonly presenceBGlobal: Float32Array; // [5]
  private readonly presenceBNote: Float32Array; // [88, 5]
  private readonly calBias: Float32Array; // [88, 5]
  private readonly onsetW: Float32Array; // [88, 64, 3]
  private readonly onsetB: Float32Array; // [88, 3]

  // Streaming caches (band-major [300, C])
  private readonly cache0Prev2 = new Float32Array(BANDS * 2);
  private readonly cache0Prev1 = new Float32Array(BANDS * 2);
  private readonly cachesPrev2: Float32Array[];
  private readonly cachesPrev1: Float32Array[];
  private readonly gruState = new Float32Array(JIT_MPE_NOTES * NOTE_DIM);

  // Preallocated scratch buffers (zero per-frame allocations)
  private readonly xNorm = new Float32Array(BANDS * 2);
  private readonly hBufA = new Float32Array(BANDS * CHANNELS_STEM);
  private readonly hBufB = new Float32Array(BANDS * CHANNELS_STEM);
  private readonly dwOut = new Float32Array(BANDS * CHANNELS_STEM);
  private readonly vNote = new Float32Array(JIT_MPE_NOTES * NOTE_DIM);
  private readonly zNote = new Float32Array(JIT_MPE_NOTES * NOTE_DIM);
  private readonly intervalHidden = new Float32Array(INTERVAL_RANK);
  private readonly gi = new Float32Array(NOTE_DIM * 3);
  private readonly gh = new Float32Array(NOTE_DIM * 3);

  private readonly pitchProbs = new Float32Array(JIT_MPE_NOTES);
  private readonly onsetProbs = new Float32Array(JIT_MPE_NOTES);
  private readonly p0 = new Float32Array(JIT_MPE_NOTES);
  private readonly p1 = new Float32Array(JIT_MPE_NOTES);
  private readonly p2 = new Float32Array(JIT_MPE_NOTES);
  private readonly chroma = new Array<number>(12).fill(0);

  public static async instantiateWasm(wasmBuffer: ArrayBuffer): Promise<WebAssembly.Instance> {
    const { instance } = await WebAssembly.instantiate(wasmBuffer, {});
    return instance;
  }

  constructor(
    safetensorsBuffer: ArrayBuffer,
    calibration: JitMpeCalibration,
    sampleRate: number,
    tuningCents = 0,
    wasmInstance?: WebAssembly.Instance | null
  ) {
    this.frontend = new JitMpeFrontend(sampleRate, tuningCents);
    const tensors = parseSafetensors(safetensorsBuffer);

    const mean = requireTensor(tensors, 'encoder.affine.mean');
    const std = requireTensor(tensors, 'encoder.affine.std');
    // Store band-major [300, 2]
    this.affineMean = new Float32Array(BANDS * 2);
    this.affineInvStd = new Float32Array(BANDS * 2);
    for (let f = 0; f < BANDS; f++) {
      this.affineMean[f * 2] = mean[f];
      this.affineMean[f * 2 + 1] = mean[BANDS + f];
      this.affineInvStd[f * 2] = std[f] > 0 ? 1 / std[f] : 1;
      this.affineInvStd[f * 2 + 1] = std[BANDS + f] > 0 ? 1 / std[BANDS + f] : 1;
    }

    // Reorder Layer 0 weight [oc, ic, dt, df] -> [oc, dt, df, ic] for tight inner loop
    const rawL0 = requireTensor(tensors, 'encoder.layers.0.weight');
    this.l0Weight = new Float32Array(CHANNELS_STEM * 3 * 7 * 2);
    for (let oc = 0; oc < CHANNELS_STEM; oc++) {
      for (let dt = 0; dt < 3; dt++) {
        for (let df = 0; df < 7; df++) {
          const dst = ((oc * 3 + dt) * 7 + df) * 2;
          this.l0Weight[dst] = rawL0[((oc * 2 + 0) * 3 + dt) * 7 + df];
          this.l0Weight[dst + 1] = rawL0[((oc * 2 + 1) * 3 + dt) * 7 + df];
        }
      }
    }
    this.l0Bias = requireTensor(tensors, 'encoder.layers.0.bias');

    this.dwWeights = [];
    this.dwBiases = [];
    this.pwWeights = [];
    this.pwBiases = [];
    this.cachesPrev2 = [];
    this.cachesPrev1 = [];
    for (let i = 1; i < DILATIONS.length; i++) {
      // dw [24, 1, 3, 7] is already contiguous as [24, 3, 7]
      this.dwWeights.push(requireTensor(tensors, `encoder.layers.${i}.dw.weight`));
      this.dwBiases.push(requireTensor(tensors, `encoder.layers.${i}.dw.bias`));
      // pw [24, 24, 1, 1] is already contiguous as [24, 24]
      this.pwWeights.push(requireTensor(tensors, `encoder.layers.${i}.pw.weight`));
      this.pwBiases.push(requireTensor(tensors, `encoder.layers.${i}.pw.bias`));
      this.cachesPrev2.push(new Float32Array(BANDS * CHANNELS_STEM));
      this.cachesPrev1.push(new Float32Array(BANDS * CHANNELS_STEM));
    }

    this.gatherWeight = requireTensor(tensors, 'encoder.gather_weight');
    this.gatherBias = requireTensor(tensors, 'encoder.gather_bias');
    this.noteBias = requireTensor(tensors, 'encoder.note_bias');
    this.intervalWeight = requireTensor(tensors, 'encoder.interval_weight');
    this.intervalBias = requireTensor(tensors, 'encoder.interval_bias');
    this.intervalOutWeight = requireTensor(tensors, 'encoder.interval_out.weight');
    this.intervalOutBias = requireTensor(tensors, 'encoder.interval_out.bias');
    this.normWeight = requireTensor(tensors, 'encoder.norm.weight');
    this.normBias = requireTensor(tensors, 'encoder.norm.bias');

    this.gruWih = requireTensor(tensors, 'gru.weight_ih_l0');
    this.gruWhh = requireTensor(tensors, 'gru.weight_hh_l0');
    this.gruBih = requireTensor(tensors, 'gru.bias_ih_l0');
    this.gruBhh = requireTensor(tensors, 'gru.bias_hh_l0');

    this.presenceW = requireTensor(tensors, 'presence.weight');
    this.presenceBGlobal = requireTensor(tensors, 'presence.bias');
    this.presenceBNote = requireTensor(tensors, 'presence_bias');
    this.calBias = buildCalibrationBias(calibration);
    this.onsetW = requireTensor(tensors, 'onset_weight');
    this.onsetB = requireTensor(tensors, 'onset_bias');

    if (wasmInstance && wasmInstance.exports) {
      const ex = wasmInstance.exports as unknown as JitMpeWasmExports;
      const mem = ex.memory.buffer;
      const write = (ptr: number, src: Float32Array) => {
        new Float32Array(mem, ptr, src.length).set(src);
      };
      write(ex.ptr_affine_mean(), this.affineMean);
      write(ex.ptr_affine_inv_std(), this.affineInvStd);
      write(ex.ptr_l0_w(), this.l0Weight);
      write(ex.ptr_l0_b(), this.l0Bias);

      // Transpose dw [7][24, 3, 7] -> [7][21, 24] for SIMD f32x4 vectorization across channels
      const dwPacked = new Float32Array(this.dwWeights.length * 21 * CHANNELS_STEM);
      const dwBPacked = new Float32Array(this.dwBiases.length * CHANNELS_STEM);
      const pwPacked = new Float32Array(this.pwWeights.length * CHANNELS_STEM * CHANNELS_STEM);
      const pwBPacked = new Float32Array(this.pwBiases.length * CHANNELS_STEM);
      for (let li = 0; li < this.dwWeights.length; li++) {
        const srcDw = this.dwWeights[li];
        const liBase = li * 21 * CHANNELS_STEM;
        for (let c = 0; c < CHANNELS_STEM; c++) {
          for (let tap = 0; tap < 21; tap++) {
            dwPacked[liBase + tap * CHANNELS_STEM + c] = srcDw[c * 21 + tap];
          }
        }
        dwBPacked.set(this.dwBiases[li], li * CHANNELS_STEM);
        pwPacked.set(this.pwWeights[li], li * CHANNELS_STEM * CHANNELS_STEM);
        pwBPacked.set(this.pwBiases[li], li * CHANNELS_STEM);
      }
      write(ex.ptr_dw_w(), dwPacked);
      write(ex.ptr_dw_b(), dwBPacked);
      write(ex.ptr_pw_w(), pwPacked);
      write(ex.ptr_pw_b(), pwBPacked);

      write(ex.ptr_gather_w(), this.gatherWeight);
      write(ex.ptr_gather_b(), this.gatherBias);
      write(ex.ptr_note_b(), this.noteBias);
      write(ex.ptr_interval_w(), this.intervalWeight);
      write(ex.ptr_interval_b(), this.intervalBias);
      write(ex.ptr_interval_out_w(), this.intervalOutWeight);
      write(ex.ptr_interval_out_b(), this.intervalOutBias);
      write(ex.ptr_norm_w(), this.normWeight);
      write(ex.ptr_norm_b(), this.normBias);
      write(ex.ptr_gru_wih(), this.gruWih);
      write(ex.ptr_gru_whh(), this.gruWhh);
      write(ex.ptr_gru_bih(), this.gruBih);
      write(ex.ptr_gru_bhh(), this.gruBhh);
      write(ex.ptr_presence_w(), this.presenceW);
      write(ex.ptr_presence_b_global(), this.presenceBGlobal);
      write(ex.ptr_presence_b_note(), this.presenceBNote);
      write(ex.ptr_cal_bias(), this.calBias);
      write(ex.ptr_onset_w(), this.onsetW);
      write(ex.ptr_onset_b(), this.onsetB);

      this.wasm = ex;
      this.wasmFeatures = new Float32Array(mem, ex.ptr_features(), BANDS * 2);
      this.wasmOutPitch = new Float32Array(mem, ex.ptr_out_pitch(), JIT_MPE_NOTES);
      this.wasmOutOnset = new Float32Array(mem, ex.ptr_out_onset(), JIT_MPE_NOTES);
      this.wasmOutP0 = new Float32Array(mem, ex.ptr_out_p0(), JIT_MPE_NOTES);
      this.wasmOutP1 = new Float32Array(mem, ex.ptr_out_p1(), JIT_MPE_NOTES);
      this.wasmOutP2 = new Float32Array(mem, ex.ptr_out_p2(), JIT_MPE_NOTES);
      this.wasm.reset();
      this.backend = 'wasm-simd';
    } else {
      this.wasm = null;
      this.wasmFeatures = null;
      this.wasmOutPitch = null;
      this.wasmOutOnset = null;
      this.wasmOutP0 = null;
      this.wasmOutP1 = null;
      this.wasmOutP2 = null;
      this.backend = 'js';
    }
  }

  public setTuningCents(cents: number): void {
    this.frontend.setTuningCents(cents);
  }

  public reset(): void {
    this.frontend.reset();
    if (this.wasm) {
      this.wasm.reset();
    }
    this.cache0Prev2.fill(0);
    this.cache0Prev1.fill(0);
    for (let i = 0; i < this.cachesPrev2.length; i++) {
      this.cachesPrev2[i].fill(0);
      this.cachesPrev1[i].fill(0);
    }
    this.gruState.fill(0);
  }

  /**
   * Push an arbitrary chunk of mono float32 PCM samples.
   * Calls `onFrame` for each completed 20 ms hop (zero extra wrapper allocations).
   */
  public pushPcm(chunk: Float32Array, onFrame: (frame: JitMpeFrameOutput) => void): void {
    for (let i = 0; i < chunk.length; i++) {
      const hop = this.frontend.pushSample(chunk[i]);
      if (hop) {
        onFrame(this.stepFeatures(hop.features, hop.rms, false));
      }
    }
  }

  /**
   * Run one causal streaming frame directly on a [2, 300] feature vector.
   * Used directly by pushPcm() and numerical parity tests.
   */
  public stepFeatures(features: Float32Array, rms = 0, copyOutputs = true): JitMpeFrameOutput {
    const t0 = performance.now();

    if (
      this.wasm &&
      this.wasmFeatures &&
      this.wasmOutPitch &&
      this.wasmOutOnset &&
      this.wasmOutP0 &&
      this.wasmOutP1 &&
      this.wasmOutP2
    ) {
      this.wasmFeatures.set(features);
      this.wasm.step();

      const chroma = this.chroma;
      chroma.fill(0);
      let maxOnset = 0;
      for (let n = 0; n < JIT_MPE_NOTES; n++) {
        const bp = this.wasmOutPitch[n];
        const op = this.wasmOutOnset[n];
        this.pitchProbs[n] = bp;
        this.onsetProbs[n] = op;
        this.p0[n] = this.wasmOutP0[n];
        this.p1[n] = this.wasmOutP1[n];
        this.p2[n] = this.wasmOutP2[n];
        chroma[(n + JIT_MPE_LOWEST_MIDI) % 12] += bp;
        if (op > maxOnset) maxOnset = op;
      }
      let sumSq = 0;
      for (let pc = 0; pc < 12; pc++) sumSq += chroma[pc] * chroma[pc];
      const norm = Math.sqrt(sumSq);
      if (norm > 1e-8) {
        for (let pc = 0; pc < 12; pc++) chroma[pc] /= norm;
      }
      const inferMs = performance.now() - t0;
      return {
        pitchProbs: copyOutputs ? this.pitchProbs.slice() : this.pitchProbs,
        onsetProbs: copyOutputs ? this.onsetProbs.slice() : this.onsetProbs,
        presenceD0: copyOutputs ? this.p0.slice() : this.p0,
        presenceD1: copyOutputs ? this.p1.slice() : this.p1,
        presenceD2: copyOutputs ? this.p2.slice() : this.p2,
        chroma: copyOutputs ? chroma.slice() : chroma,
        onset: maxOnset,
        rms,
        inferMs,
      };
    }

    // 1. Affine standardization into band-major xNorm [300, 2]
    const xNorm = this.xNorm;
    const aMean = this.affineMean;
    const aInvStd = this.affineInvStd;
    for (let f = 0; f < BANDS; f++) {
      const base = f * 2;
      xNorm[base] = (features[f] - aMean[base]) * aInvStd[base];
      xNorm[base + 1] = (features[BANDS + f] - aMean[base + 1]) * aInvStd[base + 1];
    }

    // 2. Layer 0: Conv2d(2 -> 24, (3, 7), pad=(0, 3)) + ReLU
    const c0p2 = this.cache0Prev2;
    const c0p1 = this.cache0Prev1;
    const l0W = this.l0Weight;
    const l0B = this.l0Bias;
    let hCurr = this.hBufA;
    let hNext = this.hBufB;

    for (let f = 0; f < BANDS; f++) {
      const fBase = f * CHANNELS_STEM;
      for (let oc = 0; oc < CHANNELS_STEM; oc++) {
        let sum = l0B[oc];
        const wOc = oc * 42; // 3 * 7 * 2
        for (let df = 0; df < 7; df++) {
          const sf = f + df - 3;
          if (sf < 0 || sf >= BANDS) continue;
          const sBase = sf * 2;
          const w0 = wOc + df * 2;
          const w1 = w0 + 14;
          const w2 = w1 + 14;
          sum +=
            l0W[w0] * c0p2[sBase] +
            l0W[w0 + 1] * c0p2[sBase + 1] +
            l0W[w1] * c0p1[sBase] +
            l0W[w1 + 1] * c0p1[sBase + 1] +
            l0W[w2] * xNorm[sBase] +
            l0W[w2 + 1] * xNorm[sBase + 1];
        }
        hCurr[fBase + oc] = sum > 0 ? sum : 0;
      }
    }
    // Shift Layer 0 cache
    c0p2.set(c0p1);
    c0p1.set(xNorm);

    // 3. Layers 1..7: causal Separable(24, dilation) + residual h = h + relu(y)
    const dwOut = this.dwOut;
    for (let li = 0; li < this.dwWeights.length; li++) {
      const dil = DILATIONS[li + 1];
      const cp2 = this.cachesPrev2[li];
      const cp1 = this.cachesPrev1[li];
      const dwW = this.dwWeights[li];
      const dwB = this.dwBiases[li];
      const pwW = this.pwWeights[li];
      const pwB = this.pwBiases[li];

      // Depthwise (3, 7) dilation (1, dil)
      for (let f = 0; f < BANDS; f++) {
        const outBase = f * CHANNELS_STEM;
        for (let c = 0; c < CHANNELS_STEM; c++) {
          dwOut[outBase + c] = dwB[c];
        }
        for (let df = 0; df < 7; df++) {
          const sf = f + (df - 3) * dil;
          if (sf < 0 || sf >= BANDS) continue;
          const sBase = sf * CHANNELS_STEM;
          for (let c = 0; c < CHANNELS_STEM; c++) {
            const wBase = c * 21 + df;
            dwOut[outBase + c] +=
              dwW[wBase] * cp2[sBase + c] +
              dwW[wBase + 7] * cp1[sBase + c] +
              dwW[wBase + 14] * hCurr[sBase + c];
          }
        }
      }

      // Pointwise 1x1 + ReLU + residual skip
      for (let f = 0; f < BANDS; f++) {
        const base = f * CHANNELS_STEM;
        for (let oc = 0; oc < CHANNELS_STEM; oc++) {
          const wRow = oc * CHANNELS_STEM;
          let sum = pwB[oc];
          for (let ic = 0; ic < CHANNELS_STEM; ic++) {
            sum += pwW[wRow + ic] * dwOut[base + ic];
          }
          hNext[base + oc] = hCurr[base + oc] + (sum > 0 ? sum : 0);
        }
      }

      // Update cache with pre-residual layer input hCurr
      cp2.set(cp1);
      cp1.set(hCurr);

      const tmp = hCurr;
      hCurr = hNext;
      hNext = tmp;
    }

    // 4. Harmonic Gather: [300, 24] -> [88, 64]
    const vNote = this.vNote;
    const gW = this.gatherWeight;
    const gB = this.gatherBias;
    const nB = this.noteBias;
    const strideK = CHANNELS_STEM * NOTE_DIM;
    for (let n = 0; n < JIT_MPE_NOTES; n++) {
      const vBase = n * NOTE_DIM;
      for (let d = 0; d < NOTE_DIM; d++) {
        vNote[vBase + d] = gB[d] + nB[vBase + d];
      }
      const nBandOffset = 3 * n;
      for (let k = 0; k < HARMONIC_BANDS.length; k++) {
        const band = HARMONIC_BANDS[k] + nBandOffset;
        if (band < 0 || band >= BANDS) continue;
        const uBase = band * CHANNELS_STEM;
        const wkBase = k * strideK;
        for (let c = 0; c < CHANNELS_STEM; c++) {
          const uVal = hCurr[uBase + c];
          if (uVal === 0) continue;
          const wBase = wkBase + c * NOTE_DIM;
          for (let d = 0; d < NOTE_DIM; d++) {
            vNote[vBase + d] += uVal * gW[wBase + d];
          }
        }
      }
      for (let d = 0; d < NOTE_DIM; d++) {
        const val = vNote[vBase + d];
        if (val < 0) vNote[vBase + d] = 0;
      }
    }

    // 5. Interval Aggregation + residual + LayerNorm -> zNote [88, 64]
    const zNote = this.zNote;
    const iW = this.intervalWeight;
    const iB = this.intervalBias;
    const ioW = this.intervalOutWeight;
    const ioB = this.intervalOutBias;
    const normW = this.normWeight;
    const normB = this.normBias;
    const m = this.intervalHidden;
    const strideO = NOTE_DIM * INTERVAL_RANK;

    for (let n = 0; n < JIT_MPE_NOTES; n++) {
      for (let r = 0; r < INTERVAL_RANK; r++) {
        m[r] = iB[r];
      }
      for (let o = 0; o < INTERVAL_OFFSETS.length; o++) {
        const srcN = n + INTERVAL_OFFSETS[o];
        if (srcN < 0 || srcN >= JIT_MPE_NOTES) continue;
        const sBase = srcN * NOTE_DIM;
        const woBase = o * strideO;
        for (let d = 0; d < NOTE_DIM; d++) {
          const vVal = vNote[sBase + d];
          if (vVal === 0) continue;
          const wBase = woBase + d * INTERVAL_RANK;
          for (let r = 0; r < INTERVAL_RANK; r++) {
            m[r] += vVal * iW[wBase + r];
          }
        }
      }
      for (let r = 0; r < INTERVAL_RANK; r++) {
        if (m[r] < 0) m[r] = 0;
      }

      const vBase = n * NOTE_DIM;
      let mean = 0;
      for (let d = 0; d < NOTE_DIM; d++) {
        let sum = vNote[vBase + d] + ioB[d];
        const wRow = d * INTERVAL_RANK;
        for (let r = 0; r < INTERVAL_RANK; r++) {
          sum += ioW[wRow + r] * m[r];
        }
        zNote[vBase + d] = sum;
        mean += sum;
      }
      mean /= NOTE_DIM;
      let varSum = 0;
      for (let d = 0; d < NOTE_DIM; d++) {
        const diff = zNote[vBase + d] - mean;
        varSum += diff * diff;
      }
      const invStd = 1 / Math.sqrt(varSum / NOTE_DIM + 1e-5);
      for (let d = 0; d < NOTE_DIM; d++) {
        zNote[vBase + d] = (zNote[vBase + d] - mean) * invStd * normW[d] + normB[d];
      }
    }

    // 6. Shared GRU(64 -> 64) + Presence & Onset Heads per note
    const gruState = this.gruState;
    const wih = this.gruWih;
    const whh = this.gruWhh;
    const bih = this.gruBih;
    const bhh = this.gruBhh;
    const gi = this.gi;
    const gh = this.gh;
    const pW = this.presenceW;
    const pBG = this.presenceBGlobal;
    const pBN = this.presenceBNote;
    const cBias = this.calBias;
    const oW = this.onsetW;
    const oB = this.onsetB;

    const pitchProbs = this.pitchProbs;
    const onsetProbs = this.onsetProbs;
    const p0 = this.p0;
    const p1 = this.p1;
    const p2 = this.p2;
    const chroma = this.chroma;
    chroma.fill(0);
    let maxOnset = 0;

    for (let n = 0; n < JIT_MPE_NOTES; n++) {
      const nBase = n * NOTE_DIM;
      for (let g = 0; g < 192; g++) {
        const wRow = g * NOTE_DIM;
        let si = bih[g];
        let sh = bhh[g];
        for (let d = 0; d < NOTE_DIM; d++) {
          si += wih[wRow + d] * zNote[nBase + d];
          sh += whh[wRow + d] * gruState[nBase + d];
        }
        gi[g] = si;
        gh[g] = sh;
      }
      for (let d = 0; d < NOTE_DIM; d++) {
        const r = sigmoid(gi[d] + gh[d]);
        const z = sigmoid(gi[NOTE_DIM + d] + gh[NOTE_DIM + d]);
        const nGate = Math.tanh(gi[2 * NOTE_DIM + d] + r * gh[2 * NOTE_DIM + d]);
        gruState[nBase + d] = (1 - z) * nGate + z * gruState[nBase + d];
      }

      // Presence heads d=0, 1, 2
      const bOff = n * NUM_DELAYS;
      let l0 = pBG[0] + pBN[bOff] + cBias[bOff];
      let l1 = pBG[1] + pBN[bOff + 1] + cBias[bOff + 1];
      let l2 = pBG[2] + pBN[bOff + 2] + cBias[bOff + 2];
      for (let d = 0; d < NOTE_DIM; d++) {
        const hVal = gruState[nBase + d];
        l0 += pW[d] * hVal;
        l1 += pW[NOTE_DIM + d] * hVal;
        l2 += pW[2 * NOTE_DIM + d] * hVal;
      }
      const prob0 = sigmoid(l0);
      const prob1 = sigmoid(l1);
      const prob2 = sigmoid(l2);
      p0[n] = prob0;
      p1[n] = prob1;
      p2[n] = prob2;

      const blended = 0.4 * prob0 + 0.6 * prob1;
      pitchProbs[n] = blended;
      chroma[(n + JIT_MPE_LOWEST_MIDI) % 12] += blended;

      // Onset head k=0 (d=1, 20 ms)
      let onsetLogit = oB[n * NUM_ONSET_DELAYS];
      const oNoteBase = n * NOTE_DIM * NUM_ONSET_DELAYS;
      for (let d = 0; d < NOTE_DIM; d++) {
        onsetLogit += gruState[nBase + d] * oW[oNoteBase + d * NUM_ONSET_DELAYS];
      }
      const oProb = sigmoid(onsetLogit);
      onsetProbs[n] = oProb;
      if (oProb > maxOnset) maxOnset = oProb;
    }

    // L2-normalize 12-dim chroma fold
    let sumSq = 0;
    for (let pc = 0; pc < 12; pc++) sumSq += chroma[pc] * chroma[pc];
    const norm = Math.sqrt(sumSq);
    if (norm > 1e-8) {
      for (let pc = 0; pc < 12; pc++) chroma[pc] /= norm;
    }

    const inferMs = performance.now() - t0;
    return {
      pitchProbs: copyOutputs ? pitchProbs.slice() : pitchProbs,
      onsetProbs: copyOutputs ? onsetProbs.slice() : onsetProbs,
      presenceD0: copyOutputs ? p0.slice() : p0,
      presenceD1: copyOutputs ? p1.slice() : p1,
      presenceD2: copyOutputs ? p2.slice() : p2,
      chroma: copyOutputs ? chroma.slice() : chroma,
      onset: maxOnset,
      rms,
      inferMs,
    };
  }
}

export function highestSupportedMidi(): number {
  return HIGHEST_MIDI;
}
