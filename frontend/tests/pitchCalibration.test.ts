import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CentralCCalibrator,
  estimatePitchHps,
  midiFromHz,
  midiNoteName,
} from '../src/core/pitchCalibration.ts';

function synthHarmonicSpectrum(
  f0Hz: number,
  sampleRate = 48000,
  fftSize = 4096,
  harmonics = [1.0, 0.55, 0.3, 0.15]
): Float32Array {
  const bins = fftSize / 2;
  const mag = new Float32Array(bins);
  // Synthesize Hann-windowed cosine sum directly (avoiding full FFT in test)
  const win = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
  }
  const x = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    let val = 0;
    const t = i / sampleRate;
    for (let h = 0; h < harmonics.length; h++) {
      val += harmonics[h] * Math.sin(2 * Math.PI * f0Hz * (h + 1) * t);
    }
    x[i] = val * win[i];
  }
  // Evaluate DFT magnitudes only around relevant frequency range (< 2200 Hz)
  const maxBin = Math.min(bins, Math.ceil((2200 * fftSize) / sampleRate));
  for (let k = 1; k < maxBin; k++) {
    let re = 0;
    let im = 0;
    const w = (-2 * Math.PI * k) / fftSize;
    for (let n = 0; n < fftSize; n++) {
      const ang = w * n;
      re += x[n] * Math.cos(ang);
      im += x[n] * Math.sin(ang);
    }
    mag[k] = Math.hypot(re, im);
  }
  return mag;
}

test('estimatePitchHps accurately recovers standard C4 and -18 cents flat C4', () => {
  const sr = 48000;
  const fftSize = 4096;

  const c4Ref = 261.6256;
  const estStd = estimatePitchHps(synthHarmonicSpectrum(c4Ref, sr, fftSize), sr, fftSize);
  const centsStd = 1200 * Math.log2(estStd.frequencyHz / c4Ref);
  assert.ok(Math.abs(centsStd) <= 3, `expected C4 within ±3 cents, got ${centsStd.toFixed(2)} (${estStd.frequencyHz.toFixed(2)} Hz)`);
  assert.ok(estStd.confidence >= 0.7, `expected high confidence >= 0.7, got ${estStd.confidence}`);
  assert.equal(midiNoteName(midiFromHz(estStd.frequencyHz)), 'C4');

  const c4Flat = c4Ref * Math.pow(2, -18 / 1200);
  const estFlat = estimatePitchHps(synthHarmonicSpectrum(c4Flat, sr, fftSize), sr, fftSize);
  const centsFlat = 1200 * Math.log2(estFlat.frequencyHz / c4Ref);
  assert.ok(
    Math.abs(centsFlat - -18) <= 3,
    `expected flat C4 near -18 cents (±3), got ${centsFlat.toFixed(2)} (${estFlat.frequencyHz.toFixed(2)} Hz)`
  );
  assert.ok(estFlat.confidence >= 0.7, `expected high confidence >= 0.7, got ${estFlat.confidence}`);
});

test('CentralCCalibrator locks -18 cents offset after 8 stable readings', () => {
  const c4Ref = 261.6256;
  const c4Flat = c4Ref * Math.pow(2, -18 / 1200);

  const cal = new CentralCCalibrator(0);
  let state = cal.start();
  assert.equal(state.phase, 'awaiting');

  // Wrong note should reset progress and stay awaiting
  state = cal.onReading(-28, 329.63, 0.9); // E4
  assert.equal(state.phase, 'awaiting');
  assert.equal(state.collected, 0);

  // 8 slightly varying readings around -18 cents
  const jitter = [-0.5, 0.4, -0.2, 0.3, -0.1, 0.2, -0.4, 0.1];
  for (let i = 0; i < 8; i++) {
    const hz = c4Flat * Math.pow(2, jitter[i] / 1200);
    state = cal.onReading(-25, hz, 0.88);
  }
  assert.equal(state.phase, 'ready');
  assert.equal(state.hasCalibration, true);
  assert.ok(
    Math.abs(state.offsetCents - -18) <= 3,
    `expected locked offset near -18 cents, got ${state.offsetCents}`
  );
  assert.ok(state.message.includes('偏低'));
});
