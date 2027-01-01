import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPageSystems } from '../src/core/systemDetector.ts';
import {
  computeSmartSplitRatio,
  expandSystemsForDualNotation,
  projectToClipHalf,
  resolveVisualProgress,
} from '../src/core/visualProgress.ts';
import type { AlignmentPack, PageLayout } from '../src/core/types.ts';

function fillRect(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  shade: number
) {
  const sx = Math.max(0, Math.floor(x0));
  const ex = Math.min(width - 1, Math.floor(x1));
  const sy = Math.max(0, Math.floor(y0));
  const ey = Math.min(height - 1, Math.floor(y1));
  for (let y = sy; y <= ey; y++) {
    for (let x = sx; x <= ex; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = shade;
      rgba[idx + 1] = shade;
      rgba[idx + 2] = shade;
      rgba[idx + 3] = 255;
    }
  }
}

/**
 * Render a synthetic 600x850 scanned piano sheet page with:
 * - Outer dark scanner border
 * - Centered title & right-aligned composer
 * - 4 grand-staff systems (System 1 indented, treble + bass connected by vertical barlines)
 * - Bottom page number footer
 */
function makeSyntheticPianoPage(width = 600, height = 850): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.fill(250);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

  // Dark scanner border along outer ~1.5%
  fillRect(rgba, width, height, 0, 0, width - 1, 10, 40);
  fillRect(rgba, width, height, 0, height - 11, width - 1, height - 1, 40);
  fillRect(rgba, width, height, 0, 0, 9, height - 1, 40);
  fillRect(rgba, width, height, width - 10, 0, width - 1, height - 1, 40);

  // Wide bold centered 2-line title block spanning Q1 & Q2 (must be ignored!)
  for (let x = 180; x < 420; x += 6) {
    fillRect(rgba, width, height, x, 38, x + 4, 52, 20);
    fillRect(rgba, width, height, x + 8, 56, x + 12, 68, 25);
  }
  // Right-aligned composer (should be ignored)
  for (let x = 440; x < 545; x += 8) {
    fillRect(rgba, width, height, x, 78, x + 3, 90, 40);
  }

  // 4 grand-staff systems
  const systems = [
    { topY: 130, leftX: 90, rightX: 552 }, // System 1 indented!
    { topY: 300, leftX: 44, rightX: 552 },
    { topY: 470, leftX: 44, rightX: 552 },
    { topY: 640, leftX: 44, rightX: 552 },
  ];

  const lineSpacing = 6;
  const interStaffGap = 38;
  for (const sys of systems) {
    // Treble 5 lines
    for (let l = 0; l < 5; l++) {
      const y = sys.topY + l * lineSpacing;
      fillRect(rgba, width, height, sys.leftX, y, sys.rightX, y + 1, 20);
    }
    const trebleBottom = sys.topY + 4 * lineSpacing + 1;
    const bassTop = trebleBottom + interStaffGap;
    // Bass 5 lines
    for (let l = 0; l < 5; l++) {
      const y = bassTop + l * lineSpacing;
      fillRect(rgba, width, height, sys.leftX, y, sys.rightX, y + 1, 20);
    }
    const bassBottom = bassTop + 4 * lineSpacing + 1;

    // Vertical system barline + measure barlines + closing barline connecting treble & bass
    const barXs = [
      sys.leftX,
      Math.round(sys.leftX + (sys.rightX - sys.leftX) * 0.35),
      Math.round(sys.leftX + (sys.rightX - sys.leftX) * 0.68),
      sys.rightX,
    ];
    for (const bx of barXs) {
      fillRect(rgba, width, height, bx, sys.topY, bx + 1, bassBottom, 20);
    }
  }

  // Full-width rectangular copyright border box with text strokes inside (must be ignored!)
  fillRect(rgba, width, height, 36, 785, 564, 786, 20);
  fillRect(rgba, width, height, 36, 830, 564, 832, 20);
  fillRect(rgba, width, height, 36, 785, 37, 832, 20);
  fillRect(rgba, width, height, 563, 785, 564, 832, 20);
  for (let x = 70; x < 530; x += 10) {
    fillRect(rgba, width, height, x, 798, x + 4, 806, 40);
    fillRect(rgba, width, height, x + 2, 813, x + 5, 820, 45);
  }

  return rgba;
}

function makePack(): AlignmentPack {
  const totalFrames = 200;
  const frameMeasures = Array.from({ length: totalFrames }, (_, i) => 1 + Math.floor(i / 25)); // 8 measures
  return {
    version: 1,
    score_id: 1,
    source_type: 'midi',
    hop_ms: 80,
    total_frames: totalFrames,
    total_duration_sec: 16,
    total_measures: 8,
    page_count: 2,
    page_anchors: [
      { page: 1, start_frame: 0, end_frame: 100, start_measure: 1, end_measure: 4 },
      { page: 2, start_frame: 100, end_frame: 200, start_measure: 5, end_measure: 8 },
    ],
    chroma_frames: Array.from({ length: totalFrames }, () => new Array<number>(12).fill(0)),
    frame_measures: frameMeasures,
    frame_beats: Array.from({ length: totalFrames }, () => 0),
    frame_onsets: Array.from({ length: totalFrames }, () => 0),
  };
}

test('detectPageSystems finds 4 grand-staff systems, ignores border/title/footer, detects System 1 indent', () => {
  const rgba = makeSyntheticPianoPage(600, 850);
  const systems = detectPageSystems(rgba, 600, 850);

  assert.equal(systems.length, 4, `expected 4 grand-staff systems, got ${systems.length}: ${JSON.stringify(systems)}`);
  assert.ok(
    systems[0].left > systems[1].left + 0.04,
    `expected System 1 indented relative to System 2: ${systems[0].left} vs ${systems[1].left}`
  );
  // Check vertical order and reasonable bounds around drawn systems (y=130..217, 300..387, 470..557, 640..727)
  assert.ok(systems[0].top > 0.11 && systems[0].top < 0.17, `sys0 top unexpected: ${systems[0].top}`);
  assert.ok(systems[0].bottom > 0.24 && systems[0].bottom < 0.30, `sys0 bottom unexpected: ${systems[0].bottom}`);
  assert.ok(systems[3].top > 0.72 && systems[3].top < 0.77, `sys3 top unexpected: ${systems[3].top}`);
  assert.ok(systems[3].bottom > 0.84 && systems[3].bottom < 0.90, `sys3 bottom unexpected: ${systems[3].bottom}`);
});

test('projectToClipHalf maps full, top, and bottom halves accurately', () => {
  const full = projectToClipHalf(0.2, 0.4, 'full');
  assert.equal(full.visible, true);
  assert.equal(full.topPct, 20);
  assert.equal(full.heightPct, 20);

  const topVis = projectToClipHalf(0.4, 0.6, 'top');
  assert.equal(topVis.visible, true);
  assert.equal(topVis.topPct, 80);
  assert.equal(topVis.heightPct, 20);

  const topHidden = projectToClipHalf(0.6, 0.8, 'top');
  assert.equal(topHidden.visible, false);

  const botVis = projectToClipHalf(0.4, 0.6, 'bottom');
  assert.equal(botVis.visible, true);
  assert.equal(botVis.topPct, 0);
  assert.equal(botVis.heightPct, 20);
});

test('resolveVisualProgress handles single, half with cross-page nextCue, spread, and manual system measure calibration', () => {
  const pack = makePack();
  const layoutByPage: Record<number, PageLayout> = {
    1: {
      page: 1,
      source: 'manual',
      systems: [
        { system_index: 0, top: 0.12, bottom: 0.34, left: 0.12, right: 0.92, start_measure: 1, end_measure: 2 },
        { system_index: 1, top: 0.56, bottom: 0.78, left: 0.06, right: 0.92, start_measure: 2, end_measure: 4 },
      ],
    },
    2: {
      page: 2,
      source: 'detected',
      systems: [
        { system_index: 0, top: 0.10, bottom: 0.32, left: 0.06, right: 0.92 },
        { system_index: 1, top: 0.54, bottom: 0.76, left: 0.06, right: 0.92 },
      ],
    },
  };

  // Manual calibration: Page 1 System 2 starts at measure 2 (frame 25).
  // At frame 15 -> System 0 (top half), playhead inside [0.12, 0.92].
  const s0 = resolveVisualProgress({
    currentPage: 1,
    totalPages: 2,
    turnMode: 'half',
    viewProgress: 0.15,
    followMode: 'dtw',
    pack,
    cursorFrameFloat: 15,
    layoutByPage,
  });
  assert.equal(s0.activePage, 1);
  assert.equal(s0.activeSystemIndex, 0);
  assert.equal(s0.activeHalf, 'top');
  assert.ok(s0.playheadX > 0.12 && s0.playheadX < 0.92);

  // Near end of Page 1 System 1 (frame 92/100) -> bottom half & nextCue points to Page 2 System 0
  const sEnd = resolveVisualProgress({
    currentPage: 1,
    totalPages: 2,
    turnMode: 'half',
    viewProgress: 0.92,
    followMode: 'dtw',
    pack,
    cursorFrameFloat: 92,
    layoutByPage,
  });
  assert.equal(sEnd.activePage, 1);
  assert.equal(sEnd.activeSystemIndex, 1);
  assert.equal(sEnd.activeHalf, 'bottom');
  assert.ok(sEnd.nextCue !== null);
  assert.equal(sEnd.nextCue!.page, 2);
  assert.equal(sEnd.nextCue!.systemBox.system_index, 0);

  // Spread mode: cursor at frame 130 moves activePage seamlessly to Page 2
  const spreadP2 = resolveVisualProgress({
    currentPage: 1,
    totalPages: 2,
    turnMode: 'spread',
    viewProgress: 0.65,
    followMode: 'dtw',
    pack,
    cursorFrameFloat: 130,
    layoutByPage,
  });
  assert.equal(spreadP2.activePage, 2);
  assert.equal(spreadP2.activeSystemIndex, 0);

  // Single energy_fallback mode in spread transitions from page 1 -> page 2 at 0.5
  const fbP2 = resolveVisualProgress({
    currentPage: 1,
    totalPages: 2,
    turnMode: 'spread',
    viewProgress: 0.75,
    followMode: 'energy_fallback',
    pack: null,
    cursorFrameFloat: 0,
    layoutByPage,
  });
  assert.equal(fbP2.activePage, 2);
  assert.ok(Math.abs(fbP2.activePageProgress - 0.5) < 0.01);
});

test('expandSystemsForDualNotation extends sparse teaching scores without altering dense classical pages', () => {
  // Real coordinates from photo-1.jpg (3 dual-notation systems)
  const photo1 = [
    { system_index: 0, top: 0.182, bottom: 0.3171, left: 0.1638, right: 0.8875 },
    { system_index: 1, top: 0.3968, bottom: 0.553, left: 0.1275, right: 0.8788 },
    { system_index: 2, top: 0.6564, bottom: 0.7669, left: 0.1275, right: 0.8788 },
  ];
  const expanded1 = expandSystemsForDualNotation(photo1);
  assert.ok(expanded1[0].bottom > photo1[0].bottom);
  assert.ok(expanded1[0].bottom < photo1[1].top);
  assert.ok(expanded1[1].bottom > photo1[1].bottom);
  assert.ok(expanded1[1].bottom < photo1[2].top);
  assert.ok(expanded1[2].bottom > photo1[2].bottom);
  assert.ok(expanded1[2].bottom <= 0.94);

  // Real coordinates from photo-2.jpg (2 dual-notation systems)
  const photo2 = [
    { system_index: 0, top: 0.141, bottom: 0.2522, left: 0.1275, right: 0.8788 },
    { system_index: 1, top: 0.6088, bottom: 0.7199, left: 0.1275, right: 0.8788 },
  ];
  const expanded2 = expandSystemsForDualNotation(photo2);
  assert.ok(expanded2[0].bottom >= 0.40 && expanded2[0].bottom < 0.60);
  assert.ok(expanded2[1].bottom >= 0.86 && expanded2[1].bottom <= 0.94);

  // Dense 6-system classical page (small inter-system gap < 0.055) stays untouched
  const denseClassical = Array.from({ length: 6 }, (_, i) => ({
    system_index: i,
    top: Number((0.08 + i * 0.14).toFixed(4)),
    bottom: Number((0.18 + i * 0.14).toFixed(4)),
    left: 0.07,
    right: 0.93,
  }));
  const expandedDense = expandSystemsForDualNotation(denseClassical);
  assert.deepEqual(expandedDense, denseClassical);
});

test('computeSmartSplitRatio snaps to inter-group gaps and avoids slicing dual-notation rows', () => {
  const photo1 = [
    { system_index: 0, top: 0.182, bottom: 0.3171, left: 0.1638, right: 0.8875 },
    { system_index: 1, top: 0.3968, bottom: 0.553, left: 0.1275, right: 0.8788 },
    { system_index: 2, top: 0.6564, bottom: 0.7669, left: 0.1275, right: 0.8788 },
  ];
  const split1 = computeSmartSplitRatio(photo1, true);
  assert.ok(split1 > 0.38 && split1 < 0.41, `Expected photo-1 dual split ~0.393, got ${split1}`);

  const photo2 = [
    { system_index: 0, top: 0.141, bottom: 0.2522, left: 0.1275, right: 0.8788 },
    { system_index: 1, top: 0.6088, bottom: 0.7199, left: 0.1275, right: 0.8788 },
  ];
  const split2 = computeSmartSplitRatio(photo2, true);
  assert.ok(split2 > 0.50 && split2 < 0.58, `Expected photo-2 dual split ~0.53, got ${split2}`);

  assert.equal(computeSmartSplitRatio([photo1[0]], true), 0.5);
  assert.equal(computeSmartSplitRatio([], false), 0.5);
});

test('projectToClipHalf and resolveVisualProgress respect dynamic splitRatio and dualNotation', () => {
  const splitRatio = 0.393;
  const topProj = projectToClipHalf(0.182, 0.3888, 'top', splitRatio);
  assert.equal(topProj.visible, true);
  assert.ok(topProj.topPct > 40 && topProj.topPct < 50);
  assert.ok(topProj.topPct + topProj.heightPct <= 100);

  const botHidden = projectToClipHalf(0.182, 0.3888, 'bottom', splitRatio);
  assert.equal(botHidden.visible, false);

  const botSys = projectToClipHalf(0.3968, 0.6484, 'bottom', splitRatio);
  assert.equal(botSys.visible, true);
  assert.ok(botSys.topPct >= 0 && botSys.topPct < 2);

  const layoutByPage: Record<number, PageLayout> = {
    1: {
      page: 1,
      source: 'detected',
      systems: [
        { system_index: 0, top: 0.182, bottom: 0.3171, left: 0.1638, right: 0.8875 },
        { system_index: 1, top: 0.3968, bottom: 0.553, left: 0.1275, right: 0.8788 },
        { system_index: 2, top: 0.6564, bottom: 0.7669, left: 0.1275, right: 0.8788 },
      ],
    },
  };
  const vp = resolveVisualProgress({
    currentPage: 1,
    totalPages: 1,
    turnMode: 'half',
    viewProgress: 0.1,
    followMode: 'energy_fallback',
    pack: null,
    cursorFrameFloat: 0,
    layoutByPage,
    dualNotation: true,
    splitRatio,
  });
  assert.equal(vp.activeSystemIndex, 0);
  assert.equal(vp.activeHalf, 'top');
  assert.ok(vp.systemBox.bottom > 0.38);
});

test('detectPageSystems extracts grand-staff barlines matching synthetic page geometry', () => {
  const rgba = makeSyntheticPianoPage(600, 850);
  const systems = detectPageSystems(rgba, 600, 850);
  assert.equal(systems.length, 4);

  // System 0: leftX=90 (0.15), rightX=552 (0.92), interior at 0.35 and 0.68 of span
  const expected0 = [90 / 600, (90 + 462 * 0.35) / 600, (90 + 462 * 0.68) / 600, 552 / 600];
  assert.ok(Array.isArray(systems[0].barlines), 'expected system 0 barlines array');
  assert.equal(
    systems[0].barlines!.length,
    expected0.length,
    `expected ${expected0.length} barlines on sys0, got ${JSON.stringify(systems[0].barlines)}`
  );
  for (let i = 0; i < expected0.length; i++) {
    assert.ok(
      Math.abs(systems[0].barlines![i] - expected0[i]) <= 0.025,
      `sys0 barline[${i}] mismatch: got ${systems[0].barlines![i]}, expected ~${expected0[i].toFixed(4)}`
    );
  }

  // System 1: leftX=44, rightX=552
  const expected1 = [44 / 600, (44 + 508 * 0.35) / 600, (44 + 508 * 0.68) / 600, 552 / 600];
  assert.ok(Array.isArray(systems[1].barlines), 'expected system 1 barlines array');
  assert.equal(
    systems[1].barlines!.length,
    expected1.length,
    `expected ${expected1.length} barlines on sys1, got ${JSON.stringify(systems[1].barlines)}`
  );
  for (let i = 0; i < expected1.length; i++) {
    assert.ok(
      Math.abs(systems[1].barlines![i] - expected1[i]) <= 0.025,
      `sys1 barline[${i}] mismatch: got ${systems[1].barlines![i]}, expected ~${expected1[i].toFixed(4)}`
    );
  }
});

test('resolveVisualProgress maps playheadX piecewise across unequal barlines', () => {
  // 1 system, 4 measures of 25 frames each (frames 0..99)
  const frameMeasures = Array.from({ length: 100 }, (_, i) => 1 + Math.floor(i / 25));
  const pack: AlignmentPack = {
    version: 1,
    score_id: 93,
    source_type: 'musicxml',
    hop_ms: 80,
    total_frames: 100,
    total_duration_sec: 8,
    total_measures: 4,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: 100, start_measure: 1, end_measure: 4 }],
    chroma_frames: Array.from({ length: 100 }, () => new Array<number>(12).fill(0)),
    frame_measures: frameMeasures,
    frame_beats: Array.from({ length: 100 }, () => 0),
    frame_onsets: Array.from({ length: 100 }, () => 0),
  };
  const layoutByPage: Record<number, PageLayout> = {
    1: {
      page: 1,
      source: 'detected',
      systems: [
        {
          system_index: 0,
          top: 0.14,
          bottom: 0.30,
          left: 0.10,
          right: 0.90,
          barlines: [0.10, 0.38, 0.58, 0.75, 0.90],
        },
      ],
    },
  };

  const atM2 = resolveVisualProgress({
    currentPage: 1,
    totalPages: 1,
    turnMode: 'single',
    viewProgress: 0.25,
    followMode: 'dtw',
    pack,
    cursorFrameFloat: 25,
    layoutByPage,
  });
  const atM3 = resolveVisualProgress({
    currentPage: 1,
    totalPages: 1,
    turnMode: 'single',
    viewProgress: 0.5,
    followMode: 'dtw',
    pack,
    cursorFrameFloat: 50,
    layoutByPage,
  });
  const atM4 = resolveVisualProgress({
    currentPage: 1,
    totalPages: 1,
    turnMode: 'single',
    viewProgress: 0.75,
    followMode: 'dtw',
    pack,
    cursorFrameFloat: 75,
    layoutByPage,
  });

  assert.ok(Math.abs(atM2.playheadX - 0.384) < 0.005, `expected M2 start ~0.384, got ${atM2.playheadX}`);
  assert.ok(Math.abs(atM3.playheadX - 0.584) < 0.005, `expected M3 start ~0.584, got ${atM3.playheadX}`);
  assert.ok(Math.abs(atM4.playheadX - 0.754) < 0.005, `expected M4 start ~0.754, got ${atM4.playheadX}`);
});

test('resolveVisualProgress auto-derives unequal system measures (4+4+3=11) from barlines', () => {
  const framesPerMeasure = 20;
  const totalMeasures = 11;
  const totalFrames = totalMeasures * framesPerMeasure;
  const pack: AlignmentPack = {
    version: 1,
    score_id: 93,
    source_type: 'musicxml',
    hop_ms: 80,
    total_frames: totalFrames,
    total_duration_sec: totalFrames * 0.08,
    total_measures: totalMeasures,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: totalFrames, start_measure: 1, end_measure: 11 }],
    chroma_frames: Array.from({ length: totalFrames }, () => new Array<number>(12).fill(0)),
    frame_measures: Array.from({ length: totalFrames }, (_, i) => 1 + Math.floor(i / framesPerMeasure)),
    frame_beats: Array.from({ length: totalFrames }, () => 0),
    frame_onsets: Array.from({ length: totalFrames }, () => 0),
  };
  const layoutByPage: Record<number, PageLayout> = {
    1: {
      page: 1,
      source: 'detected',
      systems: [
        { system_index: 0, top: 0.12, bottom: 0.28, left: 0.10, right: 0.90, barlines: [0.10, 0.32, 0.52, 0.71, 0.90] },
        { system_index: 1, top: 0.38, bottom: 0.54, left: 0.10, right: 0.90, barlines: [0.10, 0.30, 0.50, 0.70, 0.90] },
        { system_index: 2, top: 0.64, bottom: 0.80, left: 0.10, right: 0.90, barlines: [0.10, 0.38, 0.64, 0.90] },
      ],
    },
  };

  // Measure 9 starts at frame 8 * 20 = 160 -> must land at start of system 2 (index 2)
  const atM9 = resolveVisualProgress({
    currentPage: 1,
    totalPages: 1,
    turnMode: 'single',
    viewProgress: 160 / totalFrames,
    followMode: 'dtw',
    pack,
    cursorFrameFloat: 160,
    layoutByPage,
  });
  assert.equal(atM9.activeSystemIndex, 2, `expected M9 on system index 2, got ${atM9.activeSystemIndex}`);
  assert.equal(atM9.withinSystemProgress, 0, `expected start of system 2, got ${atM9.withinSystemProgress}`);
});

test('detectPageSystems trims commentary text above System 1 and ignores Piano label before opening barline', () => {
  const width = 600;
  const height = 850;
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.fill(250);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

  // Two dense full-width commentary text rows directly above System 1 (y=108..126)
  for (let x = 76; x < 548; x += 5) {
    fillRect(rgba, width, height, x, 108, x + 3, 114, 65);
    fillRect(rgba, width, height, x + 1, 119, x + 4, 125, 65);
  }

  // 3 grand-staff systems with "Piano"/"Pno." ink block to the left of each opening barline
  const systemsMeta = [
    { topY: 132, labelLeft: 42, openBarX: 88, rightX: 550 },
    { topY: 360, labelLeft: 42, openBarX: 82, rightX: 550 },
    { topY: 590, labelLeft: 42, openBarX: 82, rightX: 550 },
  ];
  const lineSpacing = 6;
  const interStaffGap = 38;
  for (const sys of systemsMeta) {
    const trebleBottom = sys.topY + 4 * lineSpacing + 1;
    const bassTop = trebleBottom + interStaffGap;
    const bassBottom = bassTop + 4 * lineSpacing + 1;

    // 5 treble lines and 5 bass lines
    for (let l = 0; l < 5; l++) {
      fillRect(rgba, width, height, sys.openBarX, sys.topY + l * lineSpacing, sys.rightX, sys.topY + l * lineSpacing + 1, 20);
      fillRect(rgba, width, height, sys.openBarX, bassTop + l * lineSpacing, sys.rightX, bassTop + l * lineSpacing + 1, 20);
    }

    // Left-margin "Piano" / "Pno." label & brace ink block (must not become a phantom barline)
    fillRect(rgba, width, height, sys.labelLeft, sys.topY + 26, sys.openBarX - 10, bassTop + 10, 45);
    // Faint tie connecting label region at staff heights so sLeft includes labelLeft
    fillRect(rgba, width, height, sys.labelLeft, sys.topY, sys.openBarX, sys.topY + 1, 60);
    fillRect(rgba, width, height, sys.labelLeft, sys.topY + 6, sys.openBarX, sys.topY + 7, 60);
    fillRect(rgba, width, height, sys.labelLeft, sys.topY + 12, sys.openBarX, sys.topY + 13, 60);

    // 4 measures -> 5 barlines: opening + 3 interior + closing
    const span = sys.rightX - sys.openBarX;
    const barXs = [
      sys.openBarX,
      Math.round(sys.openBarX + span * 0.25),
      Math.round(sys.openBarX + span * 0.5),
      Math.round(sys.openBarX + span * 0.75),
      sys.rightX,
    ];
    for (const bx of barXs) {
      fillRect(rgba, width, height, bx, sys.topY, bx + 1, bassBottom, 20);
    }
  }

  const systems = detectPageSystems(rgba, width, height);
  assert.equal(systems.length, 3, `expected 3 systems, got ${systems.length}`);

  // System 0 top must stay tight to y=132 (~0.155) rather than swallowing commentary at y=108 (~0.127)
  assert.ok(
    systems[0].top >= 0.138 && systems[0].top <= 0.165,
    `expected sys0 top trimmed close to staff (~0.145), got ${systems[0].top}`
  );
  for (let i = 0; i < 3; i++) {
    assert.ok(Array.isArray(systems[i].barlines), `sys${i} missing barlines`);
    assert.equal(
      systems[i].barlines!.length,
      5,
      `sys${i} expected 5 barlines (4 measures), got ${JSON.stringify(systems[i].barlines)}`
    );
  }
});

test('resolveVisualProgress rejects implausible 2+5+5=12 barline split across equal-width systems', () => {
  const totalFrames = 293;
  // 12 measures (~24..25 frames each)
  const frameMeasures = Array.from({ length: totalFrames }, (_, i) =>
    Math.min(12, 1 + Math.floor((i * 12) / totalFrames))
  );
  const pack: AlignmentPack = {
    version: 1,
    score_id: 93,
    source_type: 'musicxml',
    hop_ms: 80,
    total_frames: totalFrames,
    total_duration_sec: totalFrames * 0.08,
    total_measures: 12,
    page_count: 1,
    page_anchors: [{ page: 1, start_frame: 0, end_frame: totalFrames, start_measure: 1, end_measure: 12 }],
    chroma_frames: Array.from({ length: totalFrames }, () => new Array<number>(12).fill(0)),
    frame_measures: frameMeasures,
    frame_beats: Array.from({ length: totalFrames }, () => 0),
    frame_onsets: Array.from({ length: totalFrames }, () => 0),
  };
  const layoutByPage: Record<number, PageLayout> = {
    1: {
      page: 1,
      source: 'detected',
      systems: [
        { system_index: 0, top: 0.15, bottom: 0.31, left: 0.11, right: 0.90, barlines: [0.11, 0.50, 0.90] }, // 2 bars
        { system_index: 1, top: 0.41, bottom: 0.55, left: 0.11, right: 0.90, barlines: [0.11, 0.27, 0.43, 0.59, 0.74, 0.90] }, // 5 bars
        { system_index: 2, top: 0.67, bottom: 0.80, left: 0.11, right: 0.90, barlines: [0.11, 0.27, 0.43, 0.59, 0.74, 0.90] }, // 5 bars
      ],
    },
  };

  // Frame 55/293 (~18.8%) is Measure 3 -> MUST stay on System 0 (index 0), NOT jump to System 1!
  const atM3 = resolveVisualProgress({
    currentPage: 1,
    totalPages: 1,
    turnMode: 'single',
    viewProgress: 55 / totalFrames,
    followMode: 'dtw',
    pack,
    cursorFrameFloat: 55,
    layoutByPage,
  });
  assert.equal(atM3.activeSystemIndex, 0, `expected M3 on system 0 despite 2+5+5 barlines, got ${atM3.activeSystemIndex}`);
});

function fillColorRect(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number
) {
  const sx = Math.max(0, Math.floor(x0));
  const ex = Math.min(width - 1, Math.floor(x1));
  const sy = Math.max(0, Math.floor(y0));
  const ey = Math.min(height - 1, Math.floor(y1));
  for (let y = sy; y <= ey; y++) {
    for (let x = sx; x <= ex; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
}

function drawThreeGrandStaves(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  topYs: number[],
  openBarX: number,
  rightX: number,
  lineSpacing = 6,
  interStaffGap = 34,
  ink: [number, number, number] = [20, 20, 20]
) {
  const [ir, ig, ib] = ink;
  for (const topY of topYs) {
    const trebleBottom = topY + 4 * lineSpacing + 1;
    const bassTop = trebleBottom + interStaffGap;
    const bassBottom = bassTop + 4 * lineSpacing + 1;
    for (let l = 0; l < 5; l++) {
      fillColorRect(rgba, width, height, openBarX, topY + l * lineSpacing, rightX, topY + l * lineSpacing + 1, ir, ig, ib);
      fillColorRect(rgba, width, height, openBarX, bassTop + l * lineSpacing, rightX, bassTop + l * lineSpacing + 1, ir, ig, ib);
    }
    const span = rightX - openBarX;
    for (const f of [0, 0.25, 0.5, 0.75, 1.0]) {
      const bx = Math.round(openBarX + span * f);
      fillColorRect(rgba, width, height, bx, topY, bx + 1, bassBottom, ir, ig, ib);
    }
  }
}

test('detectPageSystems ignores 4-line top-right orange commentary and tightens System 0 above orange text', () => {
  const width = 800;
  const height = 1131;
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.fill(255);

  // Top-right 4-line orange commentary (mirrors real score_23 page 3 geometry: x=0.32..0.90, y=0.05..0.12)
  for (let row = 0; row < 4; row++) {
    const y = Math.round(height * (0.055 + row * 0.017));
    for (let x = Math.round(width * 0.32); x < Math.round(width * 0.90); x += 8) {
      fillColorRect(rgba, width, height, x, y, x + 5, y + 7, 235, 130, 30);
    }
  }
  // 2-line orange commentary right above System 0
  for (let row = 0; row < 2; row++) {
    const y = Math.round(height * (0.126 + row * 0.014));
    for (let x = Math.round(width * 0.14); x < Math.round(width * 0.88); x += 8) {
      fillColorRect(rgba, width, height, x, y, x + 5, y + 6, 235, 130, 30);
    }
  }

  drawThreeGrandStaves(rgba, width, height, [182, 476, 780], 92, 720, 7, 42);
  const systems = detectPageSystems(rgba, width, height);

  assert.equal(systems.length, 3, `expected 3 systems, got ${systems.length}: ${JSON.stringify(systems)}`);
  assert.ok(systems[0].top > 0.145 && systems[0].top < 0.165, `expected tight sys0 top ~0.151, got ${systems[0].top}`);
  for (let i = 0; i < 3; i++) {
    assert.equal(systems[i].barlines?.length, 5, `sys${i} expected 5 barlines, got ${JSON.stringify(systems[i].barlines)}`);
  }
});

test('detectPageSystems rejects top-right 4-line black broken-stroke text block', () => {
  const width = 800;
  const height = 1131;
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.fill(255);

  // Neutral black 4-line broken-stroke text block spanning Q1..Q3 (x=0.32..0.90, y=0.05..0.12)
  for (let row = 0; row < 4; row++) {
    const y = Math.round(height * (0.055 + row * 0.017));
    for (let x = Math.round(width * 0.32); x < Math.round(width * 0.90); x += 8) {
      fillColorRect(rgba, width, height, x, y, x + 4, y + 6, 25, 25, 25);
    }
  }

  drawThreeGrandStaves(rgba, width, height, [182, 476, 780], 92, 720, 7, 42);
  const systems = detectPageSystems(rgba, width, height);
  assert.equal(systems.length, 3, `expected 3 systems without black text block, got ${systems.length}: ${JSON.stringify(systems)}`);
  assert.ok(systems[0].top > 0.14, `sys0 should start at first staff, got ${systems[0].top}`);
});

test('detectPageSystems splits and retains narrow-gap grand staff merged into one interval', () => {
  const width = 600;
  const height = 850;
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.fill(255);

  // Narrow 14px inter-staff gap at height=850 merges treble+bass into one smoothed interval on System 0
  drawThreeGrandStaves(rgba, width, height, [130], 80, 540, 6, 14);
  drawThreeGrandStaves(rgba, width, height, [360, 590], 60, 540, 6, 38);

  const systems = detectPageSystems(rgba, width, height);
  assert.equal(systems.length, 3, `expected 3 grand-staff systems including narrow-gap sys0, got ${systems.length}: ${JSON.stringify(systems)}`);
  assert.ok(systems[0].top < 0.16 && systems[0].bottom > 0.21, `unexpected sys0 bounds: ${JSON.stringify(systems[0])}`);
});

test('detectPageSystems chroma safety guard preserves sepia/tinted scan staves', () => {
  const width = 600;
  const height = 850;
  const rgba = new Uint8ClampedArray(width * height * 4);
  // Cream sepia paper (245, 235, 210)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 245;
    rgba[i + 1] = 235;
    rgba[i + 2] = 210;
    rgba[i + 3] = 255;
  }

  // Brown ink (120, 75, 25) -> chroma = 95 > 42 across entire page
  drawThreeGrandStaves(rgba, width, height, [130, 360, 590], 60, 540, 6, 38, [120, 75, 25]);
  const systems = detectPageSystems(rgba, width, height);
  assert.equal(systems.length, 3, `expected 3 systems on sepia scan, got ${systems.length}`);
});


