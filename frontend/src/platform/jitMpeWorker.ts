/// <reference lib="webworker" />
import {
  JitMpeCalibration,
  JitMpeEngine,
  JIT_MPE_NOTES,
} from '../core/jitMpeEngine';

export interface JitMpeWorkerInitMsg {
  type: 'init';
  modelUrl: string;
  calibrationUrl: string;
  wasmUrl?: string;
  sampleRate: number;
  tuningCents: number;
}

export interface JitMpeWorkerPcmMsg {
  type: 'pcm';
  samples: Float32Array;
}

export interface JitMpeWorkerSetTuningMsg {
  type: 'setTuning';
  tuningCents: number;
}

export interface JitMpeWorkerResetMsg {
  type: 'reset';
}

export interface JitMpeWorkerBenchmarkMsg {
  type: 'benchmark';
  frames?: number;
}

export type JitMpeWorkerInMsg =
  | JitMpeWorkerInitMsg
  | JitMpeWorkerPcmMsg
  | JitMpeWorkerSetTuningMsg
  | JitMpeWorkerResetMsg
  | JitMpeWorkerBenchmarkMsg;

let engine: JitMpeEngine | null = null;
let hopsAccum = 0;
let aggRms = 0;
let aggOnset = 0;
let aggInferMs = 0;
const aggOnsetProbs = new Float32Array(JIT_MPE_NOTES);

function resetAccumulator(): void {
  hopsAccum = 0;
  aggRms = 0;
  aggOnset = 0;
  aggInferMs = 0;
  aggOnsetProbs.fill(0);
}

self.onmessage = async (ev: MessageEvent<JitMpeWorkerInMsg>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'init') {
    const t0 = performance.now();
    try {
      const [modelResp, calResp, wasmResp] = await Promise.all([
        fetch(msg.modelUrl),
        fetch(msg.calibrationUrl),
        msg.wasmUrl ? fetch(msg.wasmUrl).catch(() => null) : Promise.resolve(null),
      ]);
      if (!modelResp.ok) throw new Error(`模型下载失败 HTTP ${modelResp.status}`);
      if (!calResp.ok) throw new Error(`校准文件下载失败 HTTP ${calResp.status}`);

      const [modelBuf, calJson] = await Promise.all([
        modelResp.arrayBuffer(),
        calResp.json() as Promise<JitMpeCalibration>,
      ]);

      let wasmInst: WebAssembly.Instance | null = null;
      if (wasmResp && wasmResp.ok) {
        try {
          const wasmBuf = await wasmResp.arrayBuffer();
          wasmInst = await JitMpeEngine.instantiateWasm(wasmBuf);
        } catch {
          wasmInst = null;
        }
      }

      engine = new JitMpeEngine(modelBuf, calJson, msg.sampleRate, msg.tuningCents, wasmInst);
      resetAccumulator();
      const loadMs = Number((performance.now() - t0).toFixed(1));
      self.postMessage({ type: 'ready', loadMs, backend: engine.backend });
    } catch (err) {
      engine = null;
      self.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (!engine) return;

  if (msg.type === 'setTuning') {
    engine.setTuningCents(msg.tuningCents);
    return;
  }

  if (msg.type === 'reset') {
    engine.reset();
    resetAccumulator();
    return;
  }

  if (msg.type === 'pcm') {
    const hopSamples = engine.frontend.hopSamples;
    let samples = msg.samples;
    // Backlog drop guard: never allow latency to drift upward if OS throttles worker
    if (samples.length > hopSamples * 8) {
      samples = samples.subarray(samples.length - hopSamples * 4);
    }

    const eng = engine;
    eng.pushPcm(samples, (frame) => {
      hopsAccum += 1;
      if (frame.rms > aggRms) aggRms = frame.rms;
      if (frame.onset > aggOnset) aggOnset = frame.onset;
      aggInferMs += frame.inferMs;
      for (let n = 0; n < JIT_MPE_NOTES; n++) {
        if (frame.onsetProbs[n] > aggOnsetProbs[n]) {
          aggOnsetProbs[n] = frame.onsetProbs[n];
        }
      }

      // Emit every 2 hops (40 ms, 25 Hz) to halve Safari main-thread React render pressure
      if (hopsAccum >= 2) {
        const pitchOut = Array.from(frame.pitchProbs);
        const onsetOut = Array.from(aggOnsetProbs);
        const chromaOut = frame.chroma.slice();
        const inferAvg = aggInferMs / hopsAccum;
        self.postMessage({
          type: 'frame',
          rms: Number(aggRms.toFixed(5)),
          chroma: chromaOut,
          onset: Number(aggOnset.toFixed(4)),
          pitchProbs: pitchOut,
          onsetProbs: onsetOut,
          hopMs: 40,
          inferMs: Number(inferAvg.toFixed(2)),
        });
        resetAccumulator();
      }
    });
    return;
  }

  if (msg.type === 'benchmark') {
    const eng = engine;
    const warmup = 5;
    const timed = Math.max(10, Math.min(60, msg.frames ?? 20));
    const totalHops = warmup + timed;
    const sr = eng.frontend.sampleRate;
    const hopSamples = eng.frontend.hopSamples;
    const synthLen = totalHops * hopSamples;
    const chord = [50, 57, 62, 65];
    const pcm = new Float32Array(synthLen);
    for (const midi of chord) {
      const f0 = 440 * Math.pow(2, (midi - 69) / 12);
      for (let i = 0; i < synthLen; i++) {
        const t = i / sr;
        pcm[i] += 0.08 * (Math.sin(2 * Math.PI * f0 * t) + 0.4 * Math.sin(4 * Math.PI * f0 * t));
      }
    }

    eng.reset();
    const times: number[] = [];
    let hopIdx = 0;
    for (let i = 0; i < pcm.length; i++) {
      const t0 = performance.now();
      const hop = eng.frontend.pushSample(pcm[i]);
      if (hop) {
        const t1 = performance.now();
        const out = eng.stepFeatures(hop.features, hop.rms, false);
        const dt = t1 - t0 + out.inferMs;
        if (hopIdx >= warmup) times.push(dt);
        hopIdx += 1;
      }
    }
    eng.reset();

    const sorted = times.slice().sort((a, b) => a - b);
    const avgMs = times.reduce((a, b) => a + b, 0) / Math.max(1, times.length);
    const p95Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
    const maxMs = sorted[sorted.length - 1] ?? 0;
    self.postMessage({
      type: 'benchmark_result',
      avgMs: Number(avgMs.toFixed(2)),
      p95Ms: Number(p95Ms.toFixed(2)),
      maxMs: Number(maxMs.toFixed(2)),
      backend: eng.backend,
      budgetMs: 20,
      timedFrames: times.length,
    });
  }
};
