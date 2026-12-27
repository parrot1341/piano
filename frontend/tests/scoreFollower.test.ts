import test from 'node:test';
import assert from 'node:assert/strict';
import { ScoreFollower } from '../src/core/scoreFollower.ts';
import { PageTurner } from '../src/core/pageTurner.ts';
import type { AlignmentPack } from '../src/core/types.ts';

function oneHotL2(pcs: number[]): number[] {
  const vec = new Array<number>(12).fill(0);
  for (const pc of pcs) vec[((pc % 12) + 12) % 12] += 1;
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0)) || 1;
  return vec.map((v) => Number((v / norm).toFixed(4)));
}

/**
 * Build a 3-page synthetic piano score (120 frames/page, 360 frames total)
 * with a repeated rondo theme (motif A) at the start of pages 1, 2, and 3
 * (mirroring Für Elise) so we can verify no premature cross-page teleportation.
 */
function makeRepeatedThemePack(): AlignmentPack {
  const motifA = [4, 3, 4, 3, 4, 11, 2, 0, 9]; // E, D#, E, D#, E, B, D, C, A
  const page1Bridge = [0, 4, 7, 11, 0, 5, 9];
  const page2Middle = [5, 9, 0, 10, 2, 5, 7, 11, 2];
  const page3Coda = [9, 0, 4, 9, 4, 11, 4, 8, 9];

  const sequences = [
    [...motifA, ...page1Bridge],
    [...motifA, ...page2Middle],
    [...motifA, ...page3Coda],
  ];

  const framesPerPage = 120;
  const chroma_frames: number[][] = [];
  const frame_measures: number[] = [];
  const frame_beats: number[] = [];
  const frame_onsets: number[] = [];

  for (let p = 0; p < 3; p++) {
    const seq = sequences[p];
    for (let i = 0; i < framesPerPage; i++) {
      const noteIdx = Math.min(seq.length - 1, Math.floor((i * seq.length) / framesPerPage));
      const prevIdx = i > 0 ? Math.min(seq.length - 1, Math.floor(((i - 1) * seq.length) / framesPerPage)) : -1;
      chroma_frames.push(oneHotL2([seq[noteIdx]]));
      frame_measures.push(p * 8 + 1 + Math.floor((i * 8) / framesPerPage));
      frame_beats.push(Number((((i % 15) / 15) * 3).toFixed(2)));
      frame_onsets.push(noteIdx !== prevIdx ? 0.9 : 0.05);
    }
  }

  return {
    version: 1,
    score_id: 1,
    source_type: 'midi',
    hop_ms: 80,
    total_frames: framesPerPage * 3,
    total_duration_sec: framesPerPage * 3 * 0.08,
    total_measures: 24,
    page_count: 3,
    page_anchors: [
      { page: 1, start_frame: 0, end_frame: 120, start_measure: 1, end_measure: 8 },
      { page: 2, start_frame: 120, end_frame: 240, start_measure: 9, end_measure: 16 },
      { page: 3, start_frame: 240, end_frame: 360, start_measure: 17, end_measure: 24 },
    ],
    chroma_frames,
    frame_measures,
    frame_beats,
    frame_onsets,
  };
}

function runPlayback(pack: AlignmentPack, speed: number, mode: 'half' | 'spread' = 'half') {
  const turner = new PageTurner();
  let currentPage = 1;
  const turns: Array<{ from: number; to: number; frame: number }> = [];
  let sawPreTurnHalf = false;
  const measuresSeen: number[] = [];

  const follower = new ScoreFollower({
    onAlignment: (ev, progress) => {
      measuresSeen.push(ev.measure_index);
      const decision = turner.evaluate({
        currentPage,
        totalPages: 3,
        pageProgress: progress,
        confidence: ev.confidence,
        mode,
        nowMs: ev.ts_ms,
      });
      if (decision.preTurnNextHalf) sawPreTurnHalf = true;
      if (decision.reason === 'advance') {
        turns.push({ from: currentPage, to: decision.nextPage, frame: ev.global_frame ?? 0 });
        currentPage = decision.nextPage;
        follower.setCurrentPage(currentPage);
      }
    },
  });

  follower.setAlignmentPack(pack, 3);
  follower.setTurnMode(mode);
  follower.start(0, 1);

  const playSteps = Math.floor(pack.total_frames / speed);
  for (let t = 0; t < playSteps; t++) {
    const srcIdx = Math.min(pack.total_frames - 1, Math.floor(t * speed));
    follower.pushAudioFrame({
      tsMs: 10_000 + t * 80,
      rms: 0.14,
      chroma: pack.chroma_frames[srcIdx],
      onset: pack.frame_onsets[srcIdx],
    });
  }

  return { currentPage, turns, sawPreTurnHalf, measuresSeen, finalFrame: follower.getCurrentFrame() };
}

test('follows 0.65x slow and 1.4x fast tempos across repeated rondo themes without teleporting', () => {
  const pack = makeRepeatedThemePack();

  for (const speed of [0.65, 1.4]) {
    const res = runPlayback(pack, speed, 'half');
    assert.equal(res.sawPreTurnHalf, true, `speed ${speed}: should trigger half-page pre-turn`);
    assert.equal(res.currentPage, 3, `speed ${speed}: should finish on page 3`);
    assert.equal(res.turns.length, 2, `speed ${speed}: should turn 1->2 and 2->3`);
    assert.equal(res.turns[0].from, 1);
    assert.equal(res.turns[0].to, 2);
    assert.ok(res.turns[0].frame >= 100 && res.turns[0].frame <= 145, `turn 1->2 too early/late: ${res.turns[0].frame}`);
    assert.equal(res.turns[1].from, 2);
    assert.equal(res.turns[1].to, 3);
    assert.ok(res.turns[1].frame >= 220 && res.turns[1].frame <= 265, `turn 2->3 too early/late: ${res.turns[1].frame}`);
    assert.ok(res.finalFrame >= 325, `speed ${speed}: should track near end of piece, got ${res.finalFrame}`);
  }
});

test('silence gate and sustain-pedal decay guard freeze cursor drift', () => {
  const pack = makeRepeatedThemePack();
  let lastMeta: { isActiveAudio: boolean; isPedalHeld: boolean; cursorFrame: number } = {
    isActiveAudio: false,
    isPedalHeld: false,
    cursorFrame: 0,
  };

  const follower = new ScoreFollower({
    onAlignment: (_ev, _progress, meta) => {
      lastMeta = meta;
    },
  });
  follower.setAlignmentPack(pack, 3);
  follower.start(0, 1);

  // Advance cleanly for 20 frames
  for (let i = 0; i < 20; i++) {
    follower.pushAudioFrame({
      tsMs: 1000 + i * 80,
      rms: 0.16,
      chroma: pack.chroma_frames[i],
      onset: pack.frame_onsets[i],
    });
  }
  const cursorAfterPlay = follower.getCurrentFrame();
  assert.ok(cursorAfterPlay >= 12, `expected forward progress, got ${cursorAfterPlay}`);

  // Send 15 silent frames
  for (let i = 0; i < 15; i++) {
    follower.pushAudioFrame({
      tsMs: 3000 + i * 80,
      rms: 0.002,
      chroma: oneHotL2([4]),
      onset: 0.0,
    });
  }
  assert.equal(lastMeta.isActiveAudio, false);
  assert.equal(follower.getCurrentFrame(), cursorAfterPlay);

  // Send 12 decaying sustain-pedal frames (unchanging harmony, decreasing rms, zero onset)
  const heldChroma = pack.chroma_frames[cursorAfterPlay];
  for (let i = 0; i < 12; i++) {
    follower.pushAudioFrame({
      tsMs: 5000 + i * 80,
      rms: 0.12 * Math.pow(0.92, i),
      chroma: heldChroma,
      onset: 0.01,
    });
  }
  assert.equal(lastMeta.isPedalHeld, true, 'should engage sustain-pedal decay hold guard');
  assert.ok(
    Math.abs(follower.getCurrentFrame() - cursorAfterPlay) <= 8,
    'cursor should freeze quickly once pedal decay guard triggers'
  );
});

test('jumpToPage(3) re-anchors cursor and measure immediately', () => {
  const pack = makeRepeatedThemePack();
  const follower = new ScoreFollower({ onAlignment: () => {} });
  follower.setAlignmentPack(pack, 3);
  follower.start(0, 1);

  follower.jumpToPage(3);
  assert.equal(follower.getCurrentFrame(), 240);
  assert.equal(follower.getCurrentMeasure(), 17);
});

test('spread mode waits until near end of right-hand page before turning 1->3', () => {
  const pack = makeRepeatedThemePack();
  const res = runPlayback(pack, 1.0, 'spread');
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0].from, 1);
  assert.equal(res.turns[0].to, 3);
  assert.ok(res.turns[0].frame >= 210 && res.turns[0].frame <= 250, `spread turn frame unexpected: ${res.turns[0].frame}`);
});

test('recovers within <10 frames when skipping a 1-measure 1st ending into 2nd ending', () => {
  // Build a realistic melodic phrase with a 1-measure 1st ending (18 frames) skipped straight into 2nd ending
  const intro = [0, 4, 7, 0, 4, 7, 0, 4];          // C-E-G arpeggio (24 frames, 3 frames/note)
  const ending1 = [5, 9, 0, 5, 9, 0];              // F-A-C (18 frames — player skips this!)
  const ending2 = [10, 2, 5, 10, 2, 5, 10, 2];     // Bb-D-F (24 frames — distinct harmony!)
  const cont = [7, 11, 2, 7, 11, 2, 7, 11];        // G-B-D (24 frames)
  const expand = (notes: number[], perNote = 3) => notes.flatMap((n) => Array(perNote).fill(n));
  const seq = [
    ...expand(intro),
    ...expand(ending1),
    ...expand(ending2),
    ...expand(cont),
  ];
  const chroma_frames = seq.map((pc) => oneHotL2([pc]));
  const frame_measures = seq.map((_, i) => 1 + Math.floor(i / 18));
  const frame_beats = seq.map((_, i) => (i % 18) / 6);
  const frame_onsets = seq.map((_, i) => (i === 0 || seq[i] !== seq[i - 1] ? 0.9 : 0.05));

  const pack: AlignmentPack = {
    version: 1,
    score_id: 2,
    source_type: 'midi',
    hop_ms: 80,
    total_frames: seq.length,
    total_duration_sec: seq.length * 0.08,
    total_measures: 5,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: seq.length, start_measure: 1, end_measure: 5 }],
    chroma_frames,
    frame_measures,
    frame_beats,
    frame_onsets,
  };

  const follower = new ScoreFollower({ onAlignment: () => {} });
  follower.setAlignmentPack(pack, 1);
  follower.start(0, 1);

  // Play the intro (frames 0..23)
  let t = 0;
  for (let i = 0; i < 24; i++, t++) {
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.16,
      chroma: pack.chroma_frames[i],
      onset: pack.frame_onsets[i],
    });
  }
  assert.ok(follower.getCurrentFrame() >= 18 && follower.getCurrentFrame() <= 26);

  // Skip the 18-frame 1st ending and play straight into the 2nd ending (frames 42..51, only 10 frames!)
  let caughtUpInFrames: number | null = null;
  for (let k = 0; k < 10; k++, t++) {
    const src = 42 + k;
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.16,
      chroma: pack.chroma_frames[src],
      onset: pack.frame_onsets[src],
    });
    if (caughtUpInFrames === null && follower.getCurrentFrame() >= 40) {
      caughtUpInFrames = k + 1;
    }
  }
  assert.ok(
    caughtUpInFrames !== null && caughtUpInFrames < 10,
    `expected catch-up to 2nd ending in <10 frames, got ${caughtUpInFrames} (final frame=${follower.getCurrentFrame()})`
  );
});
