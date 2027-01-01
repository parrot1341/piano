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

test('bridges across corrupted M11 + empty M12 gap onto M13-M14 and turns page 2->3', () => {
  const framesPerMeasure = 25;
  const zeroChroma = new Array<number>(12).fill(0);
  const chroma_frames: number[][] = [];
  const frame_measures: number[] = [];
  const frame_beats: number[] = [];
  const frame_onsets: number[] = [];

  const pushMeasure = (measure: number, frames: number[][], onsets?: number[]) => {
    for (let i = 0; i < framesPerMeasure; i++) {
      chroma_frames.push(frames[i]);
      frame_measures.push(measure);
      frame_beats.push(Number(((i / framesPerMeasure) * 4).toFixed(2)));
      frame_onsets.push(onsets ? onsets[i] : i % 6 === 0 ? 0.85 : 0.08);
    }
  };

  // Page 1: M1-M6 (distinct filler)
  for (let m = 1; m <= 6; m++) {
    pushMeasure(m, Array.from({ length: framesPerMeasure }, () => oneHotL2([2, 6, 9])));
  }
  // Page 2: M7-M10 (valid C/F/G chords), M11 corrupted ([B] x 10 + empty x 15), M12 empty x 25
  pushMeasure(7, Array.from({ length: framesPerMeasure }, () => oneHotL2([7, 0, 2, 9])));
  pushMeasure(8, Array.from({ length: framesPerMeasure }, () => oneHotL2([0, 5, 7, 2])));
  pushMeasure(9, Array.from({ length: framesPerMeasure }, () => oneHotL2([7, 0, 9, 2])));
  pushMeasure(10, Array.from({ length: framesPerMeasure }, () => oneHotL2([0, 5, 7, 2])));
  pushMeasure(
    11,
    [
      ...Array.from({ length: 10 }, () => oneHotL2([11])),
      ...Array.from({ length: 15 }, () => zeroChroma),
    ],
    [0.8, ...Array.from({ length: 24 }, () => 0.0)]
  );
  pushMeasure(12, Array.from({ length: framesPerMeasure }, () => zeroChroma), Array.from({ length: framesPerMeasure }, () => 0.0));

  // Page 3: M13-M18 (M13 overlaps M9 somewhat, M14 G/E/C/D, rest distinct)
  pushMeasure(13, Array.from({ length: framesPerMeasure }, () => oneHotL2([7, 0, 4, 9])));
  pushMeasure(14, Array.from({ length: framesPerMeasure }, () => oneHotL2([7, 4, 0, 2])));
  for (let m = 15; m <= 18; m++) {
    pushMeasure(m, Array.from({ length: framesPerMeasure }, () => oneHotL2([4, 9, 11])));
  }

  const pack: AlignmentPack = {
    version: 1,
    score_id: 80,
    source_type: 'musicxml',
    hop_ms: 80,
    total_frames: chroma_frames.length,
    total_duration_sec: chroma_frames.length * 0.08,
    total_measures: 18,
    page_count: 3,
    page_anchors: [
      { page: 1, start_frame: 0, end_frame: 150, start_measure: 1, end_measure: 6 },
      { page: 2, start_frame: 150, end_frame: 300, start_measure: 7, end_measure: 12 },
      { page: 3, start_frame: 300, end_frame: 450, start_measure: 13, end_measure: 18 },
    ],
    chroma_frames,
    frame_measures,
    frame_beats,
    frame_onsets,
  };

  const turner = new PageTurner();
  let currentPage = 2;
  const turns: Array<{ from: number; to: number }> = [];

  const follower = new ScoreFollower({
    onAlignment: (ev, progress) => {
      const decision = turner.evaluate({
        currentPage,
        totalPages: 3,
        pageProgress: progress,
        confidence: ev.confidence,
        mode: 'half',
        nowMs: ev.ts_ms,
      });
      if (decision.reason === 'advance') {
        turns.push({ from: currentPage, to: decision.nextPage });
        currentPage = decision.nextPage;
        follower.setCurrentPage(currentPage);
      }
    },
  });

  follower.setAlignmentPack(pack, 3);
  follower.setTurnMode('half');
  follower.start(0, 2);

  let t = 0;
  const feed = (vec: number[], onset = 0.25, rms = 0.14) => {
    follower.pushAudioFrame({ tsMs: 1000 + t * 80, rms, chroma: vec, onset });
    t++;
  };

  // Play M7-M10 cleanly
  for (let m = 7; m <= 10; m++) {
    const start = (m - 1) * framesPerMeasure;
    for (let i = 0; i < framesPerMeasure; i++) {
      feed(chroma_frames[start + i], i % 6 === 0 ? 0.85 : 0.12);
    }
  }
  assert.ok(follower.getCurrentMeasure() >= 9 && follower.getCurrentMeasure() <= 10);

  // Play real M11 arpeggios (C, D, F, G, A, Ab)
  const m11Notes = [5, 2, 5, 8, 0, 2, 5, 9, 0, 2, 5, 9, 0, 2, 5, 8];
  for (let i = 0; i < framesPerMeasure; i++) {
    feed(oneHotL2([m11Notes[i % m11Notes.length]]), 0.7);
  }
  // Play real M12 high G then decaying rest
  for (let i = 0; i < 10; i++) {
    feed(oneHotL2([7]), i === 0 ? 0.85 : 0.08, 0.14 - i * 0.008);
  }
  for (let i = 0; i < 15; i++) {
    feed(oneHotL2([7]), 0.0, 0.002);
  }
  // Play real M13 and M14
  for (let i = 0; i < framesPerMeasure; i++) {
    feed(oneHotL2([7, 0, 4, 9]), i % 6 === 0 ? 0.8 : 0.12);
  }
  for (let i = 0; i < framesPerMeasure; i++) {
    feed(oneHotL2([7, 4, 0, 2]), i % 6 === 0 ? 0.8 : 0.12);
  }

  assert.equal(currentPage, 3, `expected page turn 2->3 across empty M11-M12, stayed on page ${currentPage} (M${follower.getCurrentMeasure()})`);
  assert.ok(
    turns.some((x) => x.from === 2 && x.to === 3),
    'expected explicit advance 2->3'
  );
  assert.ok(
    follower.getCurrentMeasure() >= 13,
    `expected final measure >= 13, got M${follower.getCurrentMeasure()}`
  );
});

test('tracks 0.45x slow practice tempo smoothly without backward jumps', () => {
  const pack = makeRepeatedThemePack();
  let prevFrame = 0;
  let backwardJumps = 0;

  const follower = new ScoreFollower({
    onAlignment: (_ev, _progress, meta) => {
      if (meta.cursorFrameFloat < prevFrame - 0.1) {
        backwardJumps += 1;
      }
      prevFrame = meta.cursorFrameFloat;
    },
  });

  follower.setAlignmentPack(pack, 3);
  follower.setTurnMode('single');
  follower.start(0, 1);

  const speed = 0.45;
  const playSteps = Math.floor(120 / speed);
  for (let t = 0; t < playSteps; t++) {
    const srcIdx = Math.min(119, Math.floor(t * speed));
    follower.pushAudioFrame({
      tsMs: 10_000 + t * 80,
      rms: 0.08,
      chroma: pack.chroma_frames[srcIdx],
      onset: pack.frame_onsets[srcIdx],
    });
  }

  assert.equal(backwardJumps, 0, `expected 0 backward jumps at 0.45x tempo, got ${backwardJumps}`);
  assert.ok(
    follower.getCurrentFrame() >= 95,
    `expected smooth forward tracking near end of page 1, got frame ${follower.getCurrentFrame()}`
  );
});

test('resists 0.5s loud non-score noise burst without snapping backwards', () => {
  const pack = makeRepeatedThemePack();
  const follower = new ScoreFollower({ onAlignment: () => {} });
  follower.setAlignmentPack(pack, 3);
  follower.start(0, 1);

  let t = 0;
  for (let i = 0; i < 65; i++, t++) {
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.12,
      chroma: pack.chroma_frames[i],
      onset: pack.frame_onsets[i],
    });
  }
  const beforeBurst = follower.getCurrentFrame();
  assert.ok(beforeBurst >= 50, `expected progress past frame 50, got ${beforeBurst}`);

  // 7 frames (~560ms) of loud unrelated pitch (C#)
  for (let k = 0; k < 7; k++, t++) {
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.25,
      chroma: oneHotL2([1]),
      onset: 0.35,
    });
  }
  const afterBurst = follower.getCurrentFrame();
  assert.ok(
    afterBurst >= beforeBurst,
    `expected cursor not to jump backward on noise burst: before=${beforeBurst}, after=${afterBurst}`
  );
});

test('holds visual confidence across brief quiet breath and decays on prolonged silence', () => {
  const pack = makeRepeatedThemePack();
  const confHistory: number[] = [];
  const follower = new ScoreFollower({
    onAlignment: (ev) => {
      confHistory.push(ev.confidence);
    },
  });
  follower.setAlignmentPack(pack, 3);
  follower.start(0, 1);

  let t = 0;
  for (let i = 0; i < 20; i++, t++) {
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.12,
      chroma: pack.chroma_frames[i],
      onset: pack.frame_onsets[i],
    });
  }
  const activeConf = confHistory[confHistory.length - 1];
  assert.ok(activeConf > 0.65, `expected strong active confidence, got ${activeConf}`);

  // 8 quiet frames (<= 10): confidence should remain near activeConf * 0.96
  for (let k = 0; k < 8; k++, t++) {
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.002,
      chroma: oneHotL2([4]),
      onset: 0,
    });
  }
  const briefConf = confHistory[confHistory.length - 1];
  assert.ok(briefConf >= activeConf * 0.9, `expected brief silence to retain confidence: ${briefConf} vs ${activeConf}`);

  // 18 more quiet frames (total 26): confidence should decay substantially
  for (let k = 0; k < 18; k++, t++) {
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.002,
      chroma: oneHotL2([4]),
      onset: 0,
    });
  }
  const longConf = confHistory[confHistory.length - 1];
  assert.ok(longConf < activeConf * 0.2, `expected prolonged silence to decay confidence, got ${longConf}`);
});

test('re-anchors backward on deliberate sustained repeat (>12 frames)', () => {
  // Unique pitch-class progression across 120 frames so frames 15..45 are unmistakably earlier than 80..95
  const pcs = [0, 0, 2, 2, 5, 5, 1, 1, 6, 6, 10, 10, 4, 4, 8, 8, 11, 11, 3, 3];
  const frames = Array.from({ length: 120 }, (_, i) => {
    const idx = Math.floor((i * pcs.length) / 120);
    return oneHotL2([pcs[idx]]);
  });
  const pack: AlignmentPack = {
    version: 1,
    score_id: 99,
    source_type: 'midi',
    hop_ms: 80,
    total_frames: 120,
    total_duration_sec: 9.6,
    total_measures: 5,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: 120, start_measure: 1, end_measure: 5 }],
    chroma_frames: frames,
    frame_measures: frames.map((_, i) => 1 + Math.floor(i / 24)),
    frame_beats: frames.map((_, i) => (i % 24) / 6),
    frame_onsets: frames.map((_, i) => (i % 6 === 0 ? 0.85 : 0.05)),
  };

  const follower = new ScoreFollower({ onAlignment: () => {} });
  follower.setAlignmentPack(pack, 1);
  follower.start(0, 1);

  let t = 0;
  for (let i = 0; i < 80; i++, t++) {
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.14,
      chroma: frames[i],
      onset: pack.frame_onsets[i],
    });
  }
  const advanced = follower.getCurrentFrame();
  assert.ok(advanced >= 68, `expected progress near 75, got ${advanced}`);

  // Deliberately repeat frames 42..70 (28 frames behind cursor, within backWin=38)
  for (let r = 42; r < 70; r++, t++) {
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.14,
      chroma: frames[r],
      onset: pack.frame_onsets[r],
    });
    if (r === 50) {
      // Early frames of repeat shouldn't immediately yank backwards? At least eventually re-anchor below.
    }
  }
  const afterRepeat = follower.getCurrentFrame();
  assert.ok(
    afterRepeat < advanced || afterRepeat <= 74,
    `expected deliberate sustained repeat to pull cursor back near repeated region: before=${advanced}, after=${afterRepeat}`
  );
});

test('stays locked on M3 when only bass D3 is audible after slow M2 despite identical Dm harmony in M7', () => {
  const zero = new Array<number>(12).fill(0);
  const chroma_frames: number[][] = [];
  const frame_measures: number[] = [];
  const frame_beats: number[] = [];
  const frame_onsets: number[] = [];

  const pushFrame = (vec: number[], m: number, b: number, onset = 0.08) => {
    chroma_frames.push(vec);
    frame_measures.push(m);
    frame_beats.push(b);
    frame_onsets.push(onset);
  };

  // M1 (12 frames): pickup E-C-B
  for (let i = 0; i < 12; i++) pushFrame(oneHotL2([4, 0, 11]), 1, (i / 12) * 4, i % 4 === 0 ? 0.8 : 0.05);
  // M2 (25 frames): Am (A-E-C-B)
  for (let i = 0; i < 25; i++) pushFrame(oneHotL2([9, 4, 0, 11]), 2, (i / 25) * 4, i % 6 === 0 ? 0.8 : 0.05);
  // M3 (25 frames): RH C6 held over LH D3-A3-D4-E4-F4
  for (let i = 0; i < 25; i++) {
    if (i < 4) pushFrame(oneHotL2([0, 0, 2]), 3, (i / 25) * 4, i === 0 ? 0.9 : 0.08);
    else if (i < 8) pushFrame(oneHotL2([0, 9]), 3, (i / 25) * 4, i === 4 ? 0.7 : 0.05);
    else if (i < 12) pushFrame(oneHotL2([0, 2]), 3, (i / 25) * 4, i === 8 ? 0.7 : 0.05);
    else if (i < 16) pushFrame(oneHotL2([0, 4]), 3, (i / 25) * 4, i === 12 ? 0.7 : 0.05);
    else pushFrame(oneHotL2([5, 2, 0]), 3, (i / 25) * 4, i === 16 ? 0.8 : 0.05);
  }
  // M4 (25 frames): G major with D pedal
  for (let i = 0; i < 25; i++) pushFrame(oneHotL2([7, 11, 2, 2]), 4, (i / 25) * 4, i % 6 === 0 ? 0.8 : 0.05);
  // M5 (25 frames): C/E
  for (let i = 0; i < 25; i++) pushFrame(oneHotL2([0, 4, 7]), 5, (i / 25) * 4, i % 6 === 0 ? 0.8 : 0.05);
  // M6 (25 frames): Am
  for (let i = 0; i < 25; i++) pushFrame(oneHotL2([9, 0, 4, 11]), 6, (i / 25) * 4, i % 6 === 0 ? 0.8 : 0.05);
  // M7 (31 frames): heavy Dm (D-F-A) mirroring M3
  for (let i = 0; i < 31; i++) pushFrame(oneHotL2([2, 2, 5, 9]), 7, (i / 31) * 4, i % 6 === 0 ? 0.8 : 0.05);
  // M8 (25 frames): E major
  for (let i = 0; i < 25; i++) pushFrame(oneHotL2([4, 8, 11]), 8, (i / 25) * 4, i % 6 === 0 ? 0.8 : 0.05);
  void zero;

  const pack: AlignmentPack = {
    version: 1,
    score_id: 93,
    source_type: 'musicxml',
    hop_ms: 80,
    total_frames: chroma_frames.length,
    total_duration_sec: chroma_frames.length * 0.08,
    total_measures: 8,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: chroma_frames.length, start_measure: 1, end_measure: 8 }],
    chroma_frames,
    frame_measures,
    frame_beats,
    frame_onsets,
  };

  const follower = new ScoreFollower({ onAlignment: () => {} });
  follower.setAlignmentPack(pack, 1);
  follower.start(0, 1);

  let t = 0;
  // Play slow M1->M2 (~45 frames spanning frames 12..36)
  for (let i = 0; i < 45; i++, t++) {
    const src = 12 + Math.floor((i * 25) / 45);
    follower.pushAudioFrame({
      tsMs: 1000 + t * 80,
      rms: 0.08,
      chroma: chroma_frames[src],
      onset: i % 6 === 0 ? 0.5 : 0.03,
    });
  }
  assert.equal(follower.getCurrentMeasure(), 2);

  // Play M3 slowly with pure bass D3 (no C6!) followed by A3, D4, E4, F4
  const m3Played: Array<[number, number]> = [[2, 10], [9, 8], [2, 8], [4, 8], [5, 11]];
  for (const [pc, count] of m3Played) {
    for (let k = 0; k < count; k++, t++) {
      follower.pushAudioFrame({
        tsMs: 1000 + t * 80,
        rms: 0.08,
        chroma: oneHotL2([pc]),
        onset: k === 0 ? 0.85 : 0.02,
      });
      assert.ok(
        follower.getCurrentMeasure() <= 3,
        `expected cursor not to teleport past M3 (to M${follower.getCurrentMeasure()}) at step t=${t}`
      );
    }
  }
  assert.equal(follower.getCurrentMeasure(), 3, `expected final measure M3, got M${follower.getCurrentMeasure()}`);
});

test('disruptive forward jump guard blocks 1-2 frame transient bursts matching a distant chord', () => {
  const pcs = [0, 2, 4, 5, 7, 9, 11, 1, 3, 6];
  const frames = Array.from({ length: 120 }, (_, i) => oneHotL2([pcs[Math.floor((i * pcs.length) / 120)]]));
  const pack: AlignmentPack = {
    version: 1,
    score_id: 101,
    source_type: 'midi',
    hop_ms: 80,
    total_frames: 120,
    total_duration_sec: 9.6,
    total_measures: 10,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: 120, start_measure: 1, end_measure: 10 }],
    chroma_frames: frames,
    frame_measures: frames.map((_, i) => 1 + Math.floor(i / 12)),
    frame_beats: frames.map((_, i) => (i % 12) / 3),
    frame_onsets: frames.map((_, i) => (i % 6 === 0 ? 0.85 : 0.05)),
  };

  const follower = new ScoreFollower({ onAlignment: () => {} });
  follower.setAlignmentPack(pack, 1);
  follower.start(0, 1);

  let t = 0;
  for (let i = 0; i < 32; i++, t++) {
    follower.pushAudioFrame({ tsMs: 1000 + t * 80, rms: 0.14, chroma: frames[i], onset: pack.frame_onsets[i] });
  }
  const before = follower.getCurrentFrame();

  // Inject 2-frame transient burst matching chord 28+ frames ahead (frame ~64)
  for (let k = 0; k < 2; k++, t++) {
    follower.pushAudioFrame({ tsMs: 1000 + t * 80, rms: 0.22, chroma: frames[64], onset: 0.9 });
  }
  const after = follower.getCurrentFrame();
  assert.ok(
    after - before <= 10,
    `expected transient 2-frame distant burst to be blocked: before=${before}, after=${after}`
  );
});

function probs88(midis: number[], strength = 0.92): number[] {
  const arr = new Array<number>(88).fill(0.01);
  for (const m of midis) {
    if (m >= 21 && m <= 108) arr[m - 21] = strength;
  }
  return arr;
}

test('88-key neural fusion disambiguates identical-chroma octaves (C5+E5 in M2 vs C3+E3 in M6)', () => {
  // 6 measures × 16 frames = 96 frames; M2=[72,76] (C5+E5), M6=[48,52] (C3+E3) share identical 12-dim chroma!
  const measurePitches = [
    [62, 66], // M1: D4+F#4
    [72, 76], // M2: C5+E5
    [67, 71], // M3: G4+B4
    [65, 69], // M4: F4+A4
    [67, 71], // M5: G4+B4
    [48, 52], // M6: C3+E3 (same chroma as M2!)
  ];
  const chroma_frames: number[][] = [];
  const frame_measures: number[] = [];
  const frame_beats: number[] = [];
  const frame_onsets: number[] = [];
  const events = measurePitches.map((pitches, mi) => ({
    frame: mi * 16,
    beat: 0,
    measure: mi + 1,
    pitches,
  }));

  for (let mi = 0; mi < measurePitches.length; mi++) {
    const pcs = measurePitches[mi].map((p) => p % 12);
    for (let f = 0; f < 16; f++) {
      chroma_frames.push(oneHotL2(pcs));
      frame_measures.push(mi + 1);
      frame_beats.push((f / 16) * 4);
      frame_onsets.push(f === 0 ? 0.9 : 0.05);
    }
  }

  const pack: AlignmentPack = {
    version: 1,
    score_id: 201,
    source_type: 'musicxml',
    hop_ms: 80,
    total_frames: chroma_frames.length,
    total_duration_sec: (chroma_frames.length * 80) / 1000,
    total_measures: 6,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: chroma_frames.length, start_measure: 1, end_measure: 6 }],
    chroma_frames,
    frame_measures,
    frame_beats,
    frame_onsets,
    events,
  };

  const follower = new ScoreFollower({ onAlignment: () => {} });
  follower.setAlignmentPack(pack, 1);
  follower.start(0, 1);

  let t = 0;
  // Play M1 -> M2 (C5+E5) steadily: must lock on M2, never jump to M6
  for (let mi = 0; mi < 2; mi++) {
    const pitches = measurePitches[mi];
    for (let f = 0; f < 16; f++, t++) {
      follower.pushAudioFrame({
        tsMs: 1000 + t * 80,
        rms: 0.14,
        chroma: chroma_frames[mi * 16 + f],
        onset: f === 0 ? 0.85 : 0.04,
        pitchProbs: probs88(pitches),
        onsetProbs: f === 0 ? probs88(pitches, 0.85) : probs88([], 0),
        hopMs: 80,
      });
    }
  }
  assert.equal(follower.getCurrentMeasure(), 2, `expected C5+E5 to stay locked on M2, got M${follower.getCurrentMeasure()}`);

  // Now play through M3..M6 (C3+E3): must reach M6 cleanly
  for (let mi = 2; mi < 6; mi++) {
    const pitches = measurePitches[mi];
    for (let f = 0; f < 16; f++, t++) {
      follower.pushAudioFrame({
        tsMs: 1000 + t * 80,
        rms: 0.14,
        chroma: chroma_frames[mi * 16 + f],
        onset: f === 0 ? 0.85 : 0.04,
        pitchProbs: probs88(pitches),
        onsetProbs: f === 0 ? probs88(pitches, 0.85) : probs88([], 0),
        hopMs: 80,
      });
    }
  }
  assert.equal(follower.getCurrentMeasure(), 6, `expected C3+E3 to lock cleanly on M6, got M${follower.getCurrentMeasure()}`);
});

test('40 ms hop JIT-MPE stream tracks smoothly and preserves sustain-pedal hold guard', () => {
  const measurePitches = [
    [60, 64, 67], // M1
    [62, 65, 69], // M2
    [64, 67, 71], // M3
    [65, 69, 72], // M4
  ];
  const chroma_frames: number[][] = [];
  const frame_measures: number[] = [];
  const frame_beats: number[] = [];
  const frame_onsets: number[] = [];
  const events = measurePitches.map((pitches, mi) => ({
    frame: mi * 20,
    beat: 0,
    measure: mi + 1,
    pitches,
  }));
  for (let mi = 0; mi < measurePitches.length; mi++) {
    const pcs = measurePitches[mi].map((p) => p % 12);
    for (let f = 0; f < 20; f++) {
      chroma_frames.push(oneHotL2(pcs));
      frame_measures.push(mi + 1);
      frame_beats.push((f / 20) * 4);
      frame_onsets.push(f === 0 ? 0.9 : 0.04);
    }
  }
  const pack: AlignmentPack = {
    version: 1,
    score_id: 202,
    source_type: 'midi',
    hop_ms: 80,
    total_frames: chroma_frames.length,
    total_duration_sec: (chroma_frames.length * 80) / 1000,
    total_measures: 4,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: chroma_frames.length, start_measure: 1, end_measure: 4 }],
    chroma_frames,
    frame_measures,
    frame_beats,
    frame_onsets,
    events,
  };

  let lastPedalHeld = false;
  const follower = new ScoreFollower({
    onAlignment: (_ev, _prog, meta) => {
      lastPedalHeld = meta.isPedalHeld;
    },
  });
  follower.setAlignmentPack(pack, 1);
  follower.start(0, 1);

  // Drive at 40 ms hop (2 updates per 80 ms score frame) through M1 into M2 with realistic beat attacks
  let tMs = 1000;
  for (let f = 0; f < 28; f++) {
    const mi = Math.floor(f / 20);
    const beatInBar = f % 20;
    const isBeatAttack = beatInBar % 5 === 0;
    for (let sub = 0; sub < 2; sub++) {
      const fireOnset = isBeatAttack && sub === 0;
      follower.pushAudioFrame({
        tsMs: tMs,
        rms: fireOnset ? 0.18 : 0.13,
        chroma: chroma_frames[f],
        onset: fireOnset ? 0.85 : 0.04,
        pitchProbs: probs88(measurePitches[mi]),
        onsetProbs: fireOnset ? probs88(measurePitches[mi], 0.85) : probs88([], 0),
        hopMs: 40,
      });
      tMs += 40;
    }
  }
  const beforeHold = follower.getCurrentFrame();
  assert.ok(beforeHold >= 18 && beforeHold <= 36, `expected smooth tracking into M2, got frame ${beforeHold}`);

  // Sustain pedal decay: 22 frames (~880 ms) of monotonically decaying M2 harmony with zero onset
  for (let d = 0; d < 22; d++) {
    follower.pushAudioFrame({
      tsMs: tMs,
      rms: 0.14 * Math.pow(0.95, d),
      chroma: chroma_frames[27],
      onset: 0.01,
      pitchProbs: probs88(measurePitches[1], 0.8),
      onsetProbs: probs88([], 0),
      hopMs: 40,
    });
    tMs += 40;
  }
  assert.equal(lastPedalHeld, true, 'expected sustain-pedal hold guard to engage at 40 ms hop');
  const afterHold = follower.getCurrentFrame();
  assert.ok(afterHold - beforeHold <= 6, `expected cursor held during sustain decay: ${beforeHold} -> ${afterHold}`);
});


