import { AudioFrame } from '../core/types';

/**
 * Self-contained AudioWorkletProcessor code (plain JS, zero external deps).
 * Performs 5-tap anti-aliasing low-pass filtering + 4x downsampling (e.g. 48k -> 12k),
 * 2048-point Radix-2 FFT (~5.86 Hz/bin), per-bin noise-floor subtraction,
 * CLP log compression, half-wave rectified spectral flux onset detection,
 * and 12-dim L2-normalized Chroma output every ~80 ms.
 */
const WORKLET_SOURCE = `
class PianoChromaProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.fftSize = 2048;
    this.halfBins = 1024;
    this.downsampleFactor = 4;
    this.downSampleRate = sampleRate / this.downsampleFactor;
    this.hopSamples = Math.max(128, Math.round(this.downSampleRate * 0.08));
    this.binHz = this.downSampleRate / this.fftSize;

    // 5-tap FIR low-pass anti-aliasing filter (sum = 1.0)
    this.fir = new Float32Array([0.0625, 0.25, 0.375, 0.25, 0.0625]);
    this.firHist = new Float32Array(5);
    this.firCount = 0;
    this.decimCounter = 0;

    // Ring buffer for downsampled signal
    this.ring = new Float32Array(this.fftSize);
    this.ringWrite = 0;
    this.samplesSinceHop = 0;
    this.hopEnergySum = 0;
    this.hopEnergyCount = 0;

    // Precompute Hann window & FFT tables
    this.window = new Float32Array(this.fftSize);
    for (let i = 0; i < this.fftSize; i++) {
      this.window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (this.fftSize - 1)));
    }
    this.re = new Float32Array(this.fftSize);
    this.im = new Float32Array(this.fftSize);
    this.bitRev = new Uint16Array(this.fftSize);
    for (let i = 0; i < this.fftSize; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < 11; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = r;
    }

    // Spectral state for noise floor and flux onset
    this.noiseFloor = new Float32Array(this.halfBins);
    this.prevLogMag = new Float32Array(this.halfBins);
    this.binPitchClass = new Int8Array(this.halfBins);
    this.binPitchClass.fill(-1);
    this.binWeight = new Float32Array(this.halfBins);
    const binMidi = new Int16Array(this.halfBins);
    binMidi.fill(-1);
    const semitoneCount = new Uint16Array(128);
    for (let k = 1; k < this.halfBins; k++) {
      const hz = k * this.binHz;
      if (hz >= 55 && hz <= 4200) {
        const midi = Math.max(33, Math.min(108, Math.round(69 + 12 * Math.log2(hz / 440))));
        binMidi[k] = midi;
        semitoneCount[midi]++;
        this.binPitchClass[k] = ((midi % 12) + 12) % 12;
      }
    }
    for (let k = 1; k < this.halfBins; k++) {
      const midi = binMidi[k];
      if (midi < 0) continue;
      let regWeight = 1.0;
      if (midi < 36) {
        regWeight = 0.75;
      } else if (midi > 84) {
        regWeight = Math.max(0.45, 1.0 - ((midi - 84) / 24) * 0.55);
      }
      this.binWeight[k] = regWeight / Math.max(1, semitoneCount[midi]);
    }
    this.hasPrev = false;
  }

  fftInPlace() {
    const N = this.fftSize;
    const re = this.re;
    const im = this.im;
    for (let i = 0; i < N; i++) {
      const j = this.bitRev[i];
      if (j > i) {
        const tr = re[i]; re[i] = re[j]; re[j] = tr;
        const ti = im[i]; im[i] = im[j]; im[j] = ti;
      }
    }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const angleStep = (-2 * Math.PI) / size;
      const wMulRe = Math.cos(angleStep);
      const wMulIm = Math.sin(angleStep);
      for (let start = 0; start < N; start += size) {
        let wRe = 1.0;
        let wIm = 0.0;
        for (let k = 0; k < half; k++) {
          const i1 = start + k;
          const i2 = i1 + half;
          const tRe = wRe * re[i2] - wIm * im[i2];
          const tIm = wRe * im[i2] + wIm * re[i2];
          re[i2] = re[i1] - tRe;
          im[i2] = im[i1] - tIm;
          re[i1] += tRe;
          im[i1] += tIm;
          const nwRe = wRe * wMulRe - wIm * wMulIm;
          wIm = wRe * wMulIm + wIm * wMulRe;
          wRe = nwRe;
        }
      }
    }
  }

  emitFrame() {
    const N = this.fftSize;
    const re = this.re;
    const im = this.im;
    for (let i = 0; i < N; i++) {
      const idx = (this.ringWrite + i) % N;
      re[i] = this.ring[idx] * this.window[i];
      im[i] = 0.0;
    }
    this.fftInPlace();

    const chroma = new Float32Array(12);
    let fluxSum = 0.0;
    let activeBins = 0;
    const invNorm = 2.0 / N;

    for (let k = 1; k < this.halfBins; k++) {
      const pc = this.binPitchClass[k];
      if (pc < 0) continue;
      activeBins++;

      const mag = Math.hypot(re[k], im[k]) * invNorm;
      const fl = this.noiseFloor[k];
      if (mag < fl) {
        this.noiseFloor[k] = 0.9 * fl + 0.1 * mag;
      } else {
        this.noiseFloor[k] = 0.997 * fl + 0.003 * mag;
      }
      const cleanMag = Math.max(0.0, mag - this.noiseFloor[k] * 1.05);
      const logMag = Math.log1p(25.0 * cleanMag);

      const posFlux = this.hasPrev ? Math.max(0.0, logMag - this.prevLogMag[k]) : 0.0;
      this.prevLogMag[k] = logMag;
      fluxSum += posFlux;

      chroma[pc] += (0.75 * logMag + 0.25 * posFlux) * this.binWeight[k];
    }
    this.hasPrev = true;

    let sumSq = 0.0;
    for (let i = 0; i < 12; i++) sumSq += chroma[i] * chroma[i];
    const norm = Math.sqrt(sumSq);
    const outChroma = new Array(12);
    if (norm > 1e-8) {
      for (let i = 0; i < 12; i++) outChroma[i] = Number((chroma[i] / norm).toFixed(4));
    } else {
      for (let i = 0; i < 12; i++) outChroma[i] = 0;
    }

    const rms = this.hopEnergyCount > 0 ? Math.sqrt(this.hopEnergySum / this.hopEnergyCount) : 0;
    this.hopEnergySum = 0;
    this.hopEnergyCount = 0;

    const meanFlux = activeBins > 0 ? fluxSum / activeBins : 0;
    const onset = Math.min(1.0, Math.max(0.0, meanFlux * 16.0));

    this.port.postMessage({
      rms: Number(rms.toFixed(5)),
      chroma: outChroma,
      onset: Number(onset.toFixed(4)),
    });
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch = input[0];
    if (!ch || ch.length === 0) return true;

    for (let i = 0; i < ch.length; i++) {
      const s = ch[i];
      this.hopEnergySum += s * s;
      this.hopEnergyCount++;

      // Shift 5-tap FIR delay line
      this.firHist[0] = this.firHist[1];
      this.firHist[1] = this.firHist[2];
      this.firHist[2] = this.firHist[3];
      this.firHist[3] = this.firHist[4];
      this.firHist[4] = s;

      this.decimCounter++;
      if (this.decimCounter >= this.downsampleFactor) {
        this.decimCounter = 0;
        const y =
          this.fir[0] * this.firHist[0] +
          this.fir[1] * this.firHist[1] +
          this.fir[2] * this.firHist[2] +
          this.fir[3] * this.firHist[3] +
          this.fir[4] * this.firHist[4];
        this.ring[this.ringWrite] = y;
        this.ringWrite = (this.ringWrite + 1) % this.fftSize;
        this.samplesSinceHop++;
        if (this.samplesSinceHop >= this.hopSamples) {
          this.samplesSinceHop = 0;
          this.emitFrame();
        }
      }
    }
    return true;
  }
}

registerProcessor('piano-chroma-processor', PianoChromaProcessor);
`;

/**
 * Platform adapter for microphone capture on iPad Safari PWA.
 * Uses AudioWorklet (4x downsampled 2048-pt FFT, CLP log-chroma + spectral flux onset),
 * falling back automatically to high-resolution AnalyserNode (fftSize=16384).
 * Can be swapped with a native AVAudioEngine adapter when migrating to iOS/Capacitor.
 */
export class MicrophoneAdapter {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private preampNode: GainNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private muteGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private timerId: number | null = null;
  private watchdogId: number | null = null;
  private blobUrl: string | null = null;
  private isStopped = false;
  private gainValue = 1.0;
  private activeEngine: 'worklet' | 'analyser' = 'worklet';

  public setGain(gain: number): void {
    this.gainValue = Math.max(0.5, Math.min(20, gain));
    if (this.preampNode && this.ctx) {
      this.preampNode.gain.setValueAtTime(this.gainValue, this.ctx.currentTime);
    }
  }

  public getActiveEngine(): 'worklet' | 'analyser' {
    return this.activeEngine;
  }

  public async start(
    onFrame: (frame: AudioFrame) => void,
    options?: { initialGain?: number; onEngineChange?: (engine: 'worklet' | 'analyser') => void }
  ): Promise<void> {
    if (this.ctx) return;
    this.isStopped = false;
    if (options?.initialGain !== undefined) {
      this.gainValue = Math.max(0.5, Math.min(20, options.initialGain));
    }

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        '无法访问麦克风：请使用受信任的 HTTPS 地址打开（Tailscale 域名或已信任根证书的局域网 HTTPS）'
      );
    }

    // Create and resume AudioContext synchronously inside the tap gesture BEFORE awaiting getUserMedia.
    // On iPadOS Safari/PWA, user activation can expire across the getUserMedia permission await,
    // leaving a late-created AudioContext stuck in "suspended" with zero AudioWorklet callbacks.
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    this.ctx = ctx;
    if (ctx.state !== 'running') {
      ctx.resume().catch(() => {});
    }

    let stream: MediaStream;
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            // iPadOS multi-mic arrays output very low raw RMS when AGC is disabled
            autoGainControl: true,
          },
          video: false,
        });
      } catch {
        // Fallback to relaxed constraints if iPadOS rejects disabled DSP flags
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      }
    } catch (err) {
      this.stop();
      throw err;
    }

    if (this.isStopped) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    if (ctx.state !== 'running') {
      try {
        await ctx.resume();
      } catch {
        // Ignore; statechange listener below will keep trying
      }
    }

    ctx.onstatechange = () => {
      if (!this.isStopped && this.ctx && this.ctx.state !== 'running') {
        this.ctx.resume().catch(() => {});
      }
    };

    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.onunmute = () => {
        if (!this.isStopped && this.ctx && this.ctx.state !== 'running') {
          this.ctx.resume().catch(() => {});
        }
      };
    }

    this.stream = stream;
    const source = ctx.createMediaStreamSource(stream);
    this.sourceNode = source;
    const preamp = ctx.createGain();
    preamp.gain.value = this.gainValue;
    source.connect(preamp);
    this.preampNode = preamp;

    // Primary path: AudioWorklet DSP pipeline with 1.2s silent-callback watchdog
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        this.blobUrl = url;
        await ctx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
        this.blobUrl = null;

        if (this.isStopped) return;

        let receivedWorkletFrame = false;
        const node = new AudioWorkletNode(ctx, 'piano-chroma-processor');
        node.port.onmessage = (event: MessageEvent<{ rms: number; chroma: number[]; onset: number }>) => {
          receivedWorkletFrame = true;
          if (this.watchdogId !== null) {
            window.clearTimeout(this.watchdogId);
            this.watchdogId = null;
          }
          onFrame({
            tsMs: Date.now(),
            rms: event.data.rms,
            chroma: event.data.chroma,
            onset: event.data.onset,
          });
        };

        // Route through silent gain node so WebKit pulls the audio graph without feedback
        const muteGain = ctx.createGain();
        muteGain.gain.value = 0;
        preamp.connect(node);
        node.connect(muteGain);
        muteGain.connect(ctx.destination);

        this.workletNode = node;
        this.muteGain = muteGain;
        this.activeEngine = 'worklet';
        options?.onEngineChange?.('worklet');

        // If iPadOS loads the worklet without error yet emits 0 frames, switch to AnalyserNode automatically
        this.watchdogId = window.setTimeout(() => {
          this.watchdogId = null;
          if (this.isStopped || receivedWorkletFrame || !this.ctx || !this.preampNode) return;
          this.teardownWorklet();
          this.ctx.resume().catch(() => {});
          this.activeEngine = 'analyser';
          options?.onEngineChange?.('analyser');
          this.startAnalyserFallback(this.ctx, this.preampNode, onFrame);
        }, 1200);
        return;
      } catch {
        if (this.blobUrl) {
          URL.revokeObjectURL(this.blobUrl);
          this.blobUrl = null;
        }
        this.teardownWorklet();
      }
    }

    this.activeEngine = 'analyser';
    options?.onEngineChange?.('analyser');
    this.startAnalyserFallback(ctx, preamp, onFrame);
  }

  private teardownWorklet(): void {
    if (this.watchdogId !== null) {
      window.clearTimeout(this.watchdogId);
      this.watchdogId = null;
    }
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try {
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.muteGain) {
      try {
        this.muteGain.disconnect();
      } catch {
        // ignore
      }
      this.muteGain = null;
    }
  }

  private startAnalyserFallback(
    ctx: AudioContext,
    inputNode: AudioNode,
    onFrame: (frame: AudioFrame) => void
  ): void {
    if (this.analyser) return;

    // Fallback path: high-resolution AnalyserNode (fftSize = 16384 => ~2.9 Hz/bin at 48 kHz)
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 16384;
    analyser.smoothingTimeConstant = 0.18;
    inputNode.connect(analyser);
    this.analyser = analyser;

    const timeData = new Float32Array(2048);
    const freqDb = new Float32Array(analyser.frequencyBinCount);
    const noiseFloor = new Float32Array(analyser.frequencyBinCount);
    const prevLogMag = new Float32Array(analyser.frequencyBinCount);
    let hasPrev = false;

    const binHz = ctx.sampleRate / analyser.fftSize;
    const binPitchClass = new Int8Array(analyser.frequencyBinCount);
    binPitchClass.fill(-1);
    const binWeight = new Float32Array(analyser.frequencyBinCount);
    const binMidi = new Int16Array(analyser.frequencyBinCount);
    binMidi.fill(-1);
    const semitoneCount = new Uint16Array(128);
    for (let k = 1; k < analyser.frequencyBinCount; k++) {
      const hz = k * binHz;
      if (hz >= 55 && hz <= 4200) {
        const midi = Math.max(33, Math.min(108, Math.round(69 + 12 * Math.log2(hz / 440))));
        binMidi[k] = midi;
        semitoneCount[midi]++;
        binPitchClass[k] = ((midi % 12) + 12) % 12;
      }
    }
    for (let k = 1; k < analyser.frequencyBinCount; k++) {
      const midi = binMidi[k];
      if (midi < 0) continue;
      let regWeight = 1.0;
      if (midi < 36) {
        regWeight = 0.75;
      } else if (midi > 84) {
        regWeight = Math.max(0.45, 1.0 - ((midi - 84) / 24) * 0.55);
      }
      binWeight[k] = regWeight / Math.max(1, semitoneCount[midi]);
    }

    this.timerId = window.setInterval(() => {
      if (!this.analyser || !this.ctx) return;
      if (this.ctx.state !== 'running') {
        this.ctx.resume().catch(() => {});
      }

      this.analyser.getFloatTimeDomainData(timeData);
      let sumSq = 0;
      for (let i = 0; i < timeData.length; i++) {
        sumSq += timeData[i] * timeData[i];
      }
      const rms = Math.sqrt(sumSq / timeData.length);

      this.analyser.getFloatFrequencyData(freqDb);
      const chroma = new Array<number>(12).fill(0);
      let fluxSum = 0;
      let activeBins = 0;

      for (let k = 1; k < freqDb.length; k++) {
        const pc = binPitchClass[k];
        if (pc < 0) continue;
        activeBins++;

        const db = freqDb[k];
        const mag = db > -110 ? Math.pow(10, db / 20) : 0;
        const fl = noiseFloor[k];
        if (mag < fl) {
          noiseFloor[k] = 0.9 * fl + 0.1 * mag;
        } else {
          noiseFloor[k] = 0.996 * fl + 0.004 * mag;
        }
        const cleanMag = Math.max(0, mag - noiseFloor[k] * 1.05);
        const logMag = Math.log1p(25 * cleanMag);
        const posFlux = hasPrev ? Math.max(0, logMag - prevLogMag[k]) : 0;
        prevLogMag[k] = logMag;
        fluxSum += posFlux;

        chroma[pc] += (0.75 * logMag + 0.25 * posFlux) * binWeight[k];
      }
      hasPrev = true;

      let cSq = 0;
      for (let i = 0; i < 12; i++) cSq += chroma[i] * chroma[i];
      const cNorm = Math.sqrt(cSq);
      const outChroma =
        cNorm > 1e-8 ? chroma.map((v) => Number((v / cNorm).toFixed(4))) : new Array<number>(12).fill(0);

      const meanFlux = activeBins > 0 ? fluxSum / activeBins : 0;
      const onset = Math.min(1, Math.max(0, meanFlux * 16));

      onFrame({
        tsMs: Date.now(),
        rms: Number(rms.toFixed(5)),
        chroma: outChroma,
        onset: Number(onset.toFixed(4)),
      });
    }, 80);
  }

  public stop(): void {
    this.isStopped = true;
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.teardownWorklet();
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
    if (this.preampNode) {
      try {
        this.preampNode.disconnect();
      } catch {
        // ignore
      }
      this.preampNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => {
        t.onunmute = null;
        t.stop();
      });
      this.stream = null;
    }
    if (this.ctx) {
      this.ctx.onstatechange = null;
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.analyser = null;
  }
}
