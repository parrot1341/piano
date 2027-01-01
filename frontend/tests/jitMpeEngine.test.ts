import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  JitMpeCalibration,
  JitMpeEngine,
  JIT_MPE_LOWEST_MIDI,
  buildCalibrationBias,
  parseSafetensors,
} from '../src/core/jitMpeEngine.ts';

function loadEngine(sampleRate = 48000, tuningCents = 0): JitMpeEngine {
  const modelPath = path.resolve(process.cwd(), 'frontend/public/models/jit-mpe-s1.safetensors');
  const calPath = path.resolve(process.cwd(), 'frontend/public/models/jit-mpe-s1.calibration.json');
  const buf = fs.readFileSync(modelPath);
  const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const cal = JSON.parse(fs.readFileSync(calPath, 'utf-8')) as JitMpeCalibration;
  return new JitMpeEngine(arrayBuf, cal, sampleRate, tuningCents);
}

function midiHz(midi: number, centsShift = 0): number {
  return 440.0 * Math.pow(2, (midi - 69 + centsShift / 100) / 12);
}

function synthPiano(
  notes: number[],
  durationSec: number,
  sampleRate = 48000,
  centsShift = 0
): Float32Array {
  const len = Math.floor(durationSec * sampleRate);
  const pcm = new Float32Array(len);
  const ampPerNote = 0.22 / Math.max(1, Math.sqrt(notes.length));
  const harmonicAmps = [1.0, 0.55, 0.30, 0.16, 0.08, 0.04];

  for (const midi of notes) {
    const f0 = midiHz(midi, centsShift);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      const attack = Math.min(1, t / 0.008);
      const decay = Math.exp(-t * 1.8);
      let s = 0;
      for (let h = 0; h < harmonicAmps.length; h++) {
        const fh = f0 * (h + 1);
        if (fh >= sampleRate * 0.45) break;
        const hDecay = Math.exp(-t * (1.2 + h * 0.6));
        s += harmonicAmps[h] * hDecay * Math.sin(2 * Math.PI * fh * t);
      }
      pcm[i] += ampPerNote * attack * decay * s;
    }
  }
  return pcm;
}

function runAndGetPeakProbs(engine: JitMpeEngine, pcm: Float32Array) {
  engine.reset();
  const maxProbs = new Float32Array(88);
  const frameTimes: number[] = [];
  let lastFrame = null as null | Float32Array;
  engine.pushPcm(pcm, (frame) => {
    frameTimes.push(frame.inferMs);
    lastFrame = frame.pitchProbs.slice();
    for (let n = 0; n < 88; n++) {
      if (frame.pitchProbs[n] > maxProbs[n]) maxProbs[n] = frame.pitchProbs[n];
    }
  });
  return { maxProbs, lastFrame, frameTimes };
}

test('parseSafetensors and calibration bias load real S-s1 weights cleanly', () => {
  const modelPath = path.resolve(process.cwd(), 'frontend/public/models/jit-mpe-s1.safetensors');
  const calPath = path.resolve(process.cwd(), 'frontend/public/models/jit-mpe-s1.calibration.json');
  const buf = fs.readFileSync(modelPath);
  const tensors = parseSafetensors(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  assert.ok(tensors.has('encoder.affine.mean'));
  assert.ok(tensors.has('gru.weight_ih_l0'));
  assert.ok(tensors.has('presence.weight'));
  assert.ok(tensors.has('onset_weight'));
  assert.ok(!tensors.has('encoder.unused_head.weight'));

  const cal = JSON.parse(fs.readFileSync(calPath, 'utf-8')) as JitMpeCalibration;
  const bias = buildCalibrationBias(cal);
  assert.equal(bias.length, 88 * 5);
  assert.ok(Math.abs(bias[0] - cal.registers['21-47'][0]) < 1e-6);
  assert.ok(Math.abs(bias[39 * 5] - cal.registers['48-71'][0]) < 1e-6);
});

test('real JIT-MPE S-s1 accurately detects single piano C4 without octave confusion', () => {
  const engine = loadEngine(48000, 0);
  const pcm = synthPiano([60], 0.45, 48000);
  const { maxProbs, frameTimes } = runAndGetPeakProbs(engine, pcm);

  const c4Idx = 60 - JIT_MPE_LOWEST_MIDI; // 39
  const c3Idx = 48 - JIT_MPE_LOWEST_MIDI; // 27
  const c5Idx = 72 - JIT_MPE_LOWEST_MIDI; // 51

  let bestIdx = 0;
  for (let i = 1; i < 88; i++) {
    if (maxProbs[i] > maxProbs[bestIdx]) bestIdx = i;
  }

  const steady = frameTimes.slice(3);
  const avgMs = steady.reduce((a, b) => a + b, 0) / Math.max(1, steady.length);
  const sorted = steady.slice().sort((a, b) => a - b);
  const p95Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  console.log(
    `[JIT-MPE Node Bench 48kHz] frames=${frameTimes.length}, avg=${avgMs.toFixed(2)}ms, p95=${p95Ms.toFixed(2)}ms, C4=${maxProbs[c4Idx].toFixed(3)}, C3=${maxProbs[c3Idx].toFixed(3)}, C5=${maxProbs[c5Idx].toFixed(3)}, topMIDI=${bestIdx + 21}`
  );

  assert.equal(bestIdx, c4Idx, `expected top key C4 (60), got MIDI ${bestIdx + 21}`);
  assert.ok(maxProbs[c4Idx] >= 0.70, `expected C4 prob >= 0.70, got ${maxProbs[c4Idx].toFixed(3)}`);
  assert.ok(maxProbs[c3Idx] < 0.35, `expected octave-wrong C3 < 0.35, got ${maxProbs[c3Idx].toFixed(3)}`);
  assert.ok(maxProbs[c5Idx] < 0.35, `expected octave-wrong C5 < 0.35, got ${maxProbs[c5Idx].toFixed(3)}`);
});

test('real JIT-MPE S-s1 accurately detects polyphonic Dm chord (D3 A3 D4 F4)', () => {
  const engine = loadEngine(48000, 0);
  const chord = [50, 57, 62, 65];
  const pcm = synthPiano(chord, 0.50, 48000);
  const { maxProbs } = runAndGetPeakProbs(engine, pcm);

  const summary = chord.map((m) => `${m}:${maxProbs[m - 21].toFixed(3)}`).join(' ');
  console.log(
    `[JIT-MPE Dm] ${summary}, D5=${maxProbs[74 - 21].toFixed(3)}, F5=${maxProbs[77 - 21].toFixed(3)}`
  );

  for (const m of chord) {
    assert.ok(
      maxProbs[m - JIT_MPE_LOWEST_MIDI] >= 0.55,
      `expected MIDI ${m} prob >= 0.55, got ${maxProbs[m - JIT_MPE_LOWEST_MIDI].toFixed(3)}`
    );
  }
  assert.ok(maxProbs[74 - JIT_MPE_LOWEST_MIDI] < 0.45, `D5 false positive too high: ${maxProbs[74 - 21].toFixed(3)}`);
  assert.ok(maxProbs[77 - JIT_MPE_LOWEST_MIDI] < 0.45, `F5 false positive too high: ${maxProbs[77 - 21].toFixed(3)}`);
});

test('tuningCents(-18) recovers -18 cents flat C4 and reset() is deterministic', () => {
  const flatPcm = synthPiano([60], 0.45, 48000, -18);
  const engine = loadEngine(48000, -18);
  const run1 = runAndGetPeakProbs(engine, flatPcm);
  const run2 = runAndGetPeakProbs(engine, flatPcm);
  const c4Idx = 60 - JIT_MPE_LOWEST_MIDI;

  console.log(`[JIT-MPE -18c C4] prob=${run1.maxProbs[c4Idx].toFixed(3)}`);
  assert.ok(
    run1.maxProbs[c4Idx] >= 0.70,
    `expected flat C4 prob >= 0.70 with -18c compensation, got ${run1.maxProbs[c4Idx].toFixed(3)}`
  );

  for (let i = 0; i < 88; i++) {
    assert.equal(run1.maxProbs[i], run2.maxProbs[i], `non-deterministic output at key ${i}`);
  }
});

test('WASM SIMD kernel matches pure-TS within 1e-3 and runs <= 10 ms/frame total', async () => {
  const modelPath = path.resolve(process.cwd(), 'frontend/public/models/jit-mpe-s1.safetensors');
  const calPath = path.resolve(process.cwd(), 'frontend/public/models/jit-mpe-s1.calibration.json');
  const wasmPath = path.resolve(process.cwd(), 'frontend/public/models/jit-mpe-kernel.wasm');
  const buf = fs.readFileSync(modelPath);
  const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const cal = JSON.parse(fs.readFileSync(calPath, 'utf-8')) as JitMpeCalibration;
  const wasmBuf = fs.readFileSync(wasmPath);
  const wasmInst = await JitMpeEngine.instantiateWasm(
    wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength)
  );

  const jsEngine = new JitMpeEngine(arrayBuf, cal, 48000, 0);
  const wasmEngine = new JitMpeEngine(arrayBuf, cal, 48000, 0, wasmInst);
  assert.equal(jsEngine.backend, 'js');
  assert.equal(wasmEngine.backend, 'wasm-simd');

  const cases: Array<{ name: string; notes: number[]; cents: number }> = [
    { name: 'C4', notes: [60], cents: 0 },
    { name: 'Dm', notes: [50, 57, 62, 65], cents: 0 },
    { name: 'C4 -18c', notes: [60], cents: -18 },
  ];

  for (const tc of cases) {
    jsEngine.setTuningCents(tc.cents);
    wasmEngine.setTuningCents(tc.cents);
    const pcm = synthPiano(tc.notes, 0.50, 48000, tc.cents);
    const jsRes = runAndGetPeakProbs(jsEngine, pcm);
    const wasmRes = runAndGetPeakProbs(wasmEngine, pcm);

    let maxDiff = 0;
    for (let i = 0; i < 88; i++) {
      const diff = Math.abs(jsRes.maxProbs[i] - wasmRes.maxProbs[i]);
      if (diff > maxDiff) maxDiff = diff;
    }
    assert.ok(
      maxDiff < 1e-3,
      `${tc.name}: WASM vs JS max diff ${maxDiff} >= 1e-3`
    );

    if (tc.name === 'Dm') {
      assert.ok(wasmRes.maxProbs[50 - 21] >= 0.55);
      assert.ok(wasmRes.maxProbs[57 - 21] >= 0.55);
      assert.ok(wasmRes.maxProbs[62 - 21] >= 0.55);
      assert.ok(wasmRes.maxProbs[65 - 21] >= 0.55);
    }
  }

  // Dedicated 40-frame steady-state benchmark (frontend + WASM SIMD neural step)
  wasmEngine.setTuningCents(0);
  wasmEngine.reset();
  const benchPcm = synthPiano([50, 57, 62, 65], 1.0, 48000, 0);
  let feMs = 0;
  let nnMs = 0;
  let idx = 0;
  for (let i = 0; i < benchPcm.length; i++) {
    const t0 = performance.now();
    const hop = wasmEngine.frontend.pushSample(benchPcm[i]);
    if (hop) {
      const t1 = performance.now();
      const out = wasmEngine.stepFeatures(hop.features, hop.rms, false);
      if (idx >= 10) {
        feMs += t1 - t0;
        nnMs += out.inferMs;
      }
      idx++;
    }
  }
  const steadyCount = Math.max(1, idx - 10);
  const feAvg = feMs / steadyCount;
  const nnAvg = nnMs / steadyCount;
  const totalAvg = feAvg + nnAvg;
  console.log(
    `[JIT-MPE WASM-SIMD Node Bench 48kHz] steady=${steadyCount}, feAvg=${feAvg.toFixed(2)}ms, nnAvg=${nnAvg.toFixed(2)}ms, totalAvg=${totalAvg.toFixed(2)}ms`
  );
  assert.ok(
    totalAvg <= 10.0,
    `expected WASM SIMD total frame time <= 10.0 ms, got ${totalAvg.toFixed(2)} ms`
  );
});
