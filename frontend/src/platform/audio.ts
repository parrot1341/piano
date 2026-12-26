import { AudioFrame } from '../core/types';

/**
 * Platform adapter for microphone capture on iPad Safari PWA.
 * Can be swapped with a native AVAudioEngine adapter when migrating to iOS/Capacitor.
 */
export class MicrophoneAdapter {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private timerId: number | null = null;

  public async start(onFrame: (frame: AudioFrame) => void): Promise<void> {
    if (this.ctx) return;

    // Must be called from a user gesture on iPad Safari
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);

    this.stream = stream;
    this.ctx = ctx;
    this.analyser = analyser;

    const timeData = new Float32Array(analyser.fftSize);
    const freqData = new Float32Array(analyser.frequencyBinCount);

    this.timerId = window.setInterval(() => {
      if (!this.analyser || !this.ctx) return;

      this.analyser.getFloatTimeDomainData(timeData);
      let sumSq = 0;
      for (let i = 0; i < timeData.length; i++) {
        sumSq += timeData[i] * timeData[i];
      }
      const rms = Math.sqrt(sumSq / timeData.length);

      this.analyser.getFloatFrequencyData(freqData);
      const chroma = computeSimpleChroma(freqData, this.ctx.sampleRate, this.analyser.fftSize);

      onFrame({
        tsMs: Date.now(),
        rms,
        chroma,
      });
    }, 80);
  }

  public stop(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.analyser = null;
  }
}

function computeSimpleChroma(freqDb: Float32Array, sampleRate: number, fftSize: number): number[] {
  const chroma = new Array<number>(12).fill(0);
  const binHz = sampleRate / fftSize;

  // Piano fundamental range roughly A0 (27.5 Hz) to C8 (4186 Hz)
  for (let i = 1; i < freqDb.length; i++) {
    const hz = i * binHz;
    if (hz < 55 || hz > 4200) continue;
    const db = freqDb[i];
    if (db < -90) continue;

    const energy = Math.pow(10, db / 20);
    const midi = 69 + 12 * Math.log2(hz / 440);
    const pitchClass = ((Math.round(midi) % 12) + 12) % 12;
    chroma[pitchClass] += energy;
  }

  const maxVal = Math.max(...chroma, 1e-6);
  return chroma.map((v) => Number((v / maxVal).toFixed(3)));
}
