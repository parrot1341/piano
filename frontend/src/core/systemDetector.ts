import { SystemBox } from './types';

function clamp(v: number, min: number, max: number): number {
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function round4(v: number): number {
  return Number(clamp(v, 0.01, 0.99).toFixed(4));
}

/**
 * Fallback evenly spaced grand-staff bands when automatic detection finds no staves.
 */
export function buildFallbackSystems(count = 4): SystemBox[] {
  const n = Math.max(1, count);
  const topEdge = 0.13;
  const bottomEdge = 0.89;
  const span = bottomEdge - topEdge;
  const step = span / n;
  const boxHeight = step * 0.78;
  const pad = (step - boxHeight) * 0.5;
  const systems: SystemBox[] = [];
  for (let i = 0; i < n; i++) {
    const top = topEdge + i * step + pad;
    systems.push({
      system_index: i,
      top: round4(top),
      bottom: round4(top + boxHeight),
      left: 0.07,
      right: 0.93,
    });
  }
  return systems;
}

interface RawStaff {
  top: number;
  bottom: number;
  staffTop: number;
  staffBottom: number;
  left: number;
  right: number;
}

interface StaffLinePeak {
  y: number;
  density: number;
}

function extractStaffLinePeaks(
  rowDensity: Float32Array,
  top: number,
  bottom: number,
  minPeakDist: number
): StaffLinePeak[] {
  const peaks: StaffLinePeak[] = [];
  let lastPeakY = -99999;
  for (let y = top; y <= bottom; y++) {
    const d = rowDensity[y];
    if (d < 0.22) continue;
    const prev = y > 0 ? rowDensity[y - 1] : 0;
    const next = y + 1 < rowDensity.length ? rowDensity[y + 1] : 0;
    if (d >= prev && d >= next && y - lastPeakY >= minPeakDist) {
      peaks.push({ y, density: d });
      lastPeakY = y;
    }
  }
  return peaks;
}

const MAX_INK_CHROMA = 42;

function maxHorizontalLineRunRatio(
  isInk: Uint8Array,
  y: number,
  xMin: number,
  xMax: number,
  width: number,
  height: number
): number {
  let best = 0;
  let cur = 0;
  let gap = 0;
  const rowOff = y * width;
  const hasPrev = y > 0;
  const hasNext = y + 1 < height;
  for (let x = xMin; x < xMax; x++) {
    const hit =
      isInk[rowOff + x] ||
      (hasPrev && isInk[rowOff - width + x]) ||
      (hasNext && isInk[rowOff + width + x]);
    if (hit) {
      cur += gap + 1;
      gap = 0;
      if (cur > best) best = cur;
    } else if (cur > 0) {
      gap++;
      if (gap > 2) {
        cur = 0;
        gap = 0;
      }
    }
  }
  return best / Math.max(1, xMax - xMin);
}

function extractContinuousStaffLinePeaks(
  rowDensity: Float32Array,
  isInk: Uint8Array,
  top: number,
  bottom: number,
  minPeakDist: number,
  xMin: number,
  xMax: number,
  width: number,
  height: number
): StaffLinePeak[] {
  const rawPeaks = extractStaffLinePeaks(rowDensity, top, bottom, minPeakDist);
  return rawPeaks.filter(
    (p) => maxHorizontalLineRunRatio(isInk, p.y, xMin, xMax, width, height) >= 0.22
  );
}

function findBestStaffWindow(
  allPeaks: StaffLinePeak[],
  height: number
): { staffTop: number; staffBottom: number } | null {
  if (allPeaks.length < 4) {
    return null;
  }

  let maxPeak = 0;
  for (const p of allPeaks) {
    if (p.density > maxPeak) maxPeak = p.density;
  }
  const strongThreshold = Math.max(0.28, maxPeak * 0.55);
  const strong = allPeaks.filter((p) => p.density >= strongThreshold);

  const searchWindow = (
    peaks: StaffLinePeak[],
    winSize: number,
    maxGapRatio: number
  ): { staffTop: number; staffBottom: number } | null => {
    if (peaks.length < winSize) return null;
    const minGapPx = height * 0.003;
    const maxSpanPx = height * 0.075;
    let bestScore = -Infinity;
    let best: { staffTop: number; staffBottom: number } | null = null;

    for (let i = 0; i <= peaks.length - winSize; i++) {
      const startY = peaks[i].y;
      const endY = peaks[i + winSize - 1].y;
      if (endY - startY > maxSpanPx) continue;

      let minGap = Infinity;
      let maxGap = 0;
      let valid = true;
      let densitySum = 0;
      for (let k = 0; k < winSize; k++) {
        densitySum += peaks[i + k].density;
        if (k + 1 < winSize) {
          const g = peaks[i + k + 1].y - peaks[i + k].y;
          if (g < minGapPx) {
            valid = false;
            break;
          }
          if (g < minGap) minGap = g;
          if (g > maxGap) maxGap = g;
        }
      }
      if (!valid || maxGap > minGap * maxGapRatio) continue;
      const meanDensity = densitySum / winSize;
      const score = meanDensity - 0.12 * ((maxGap - minGap) / Math.max(1, minGap));
      if (score > bestScore) {
        bestScore = score;
        best = { staffTop: startY, staffBottom: endY };
      }
    }
    return best;
  };

  return searchWindow(strong, 5, 1.85) || searchWindow(strong, 4, 2.55);
}

function findStaffWindowsInInterval(
  peaks: StaffLinePeak[],
  height: number
): Array<{ staffTop: number; staffBottom: number }> {
  const first = findBestStaffWindow(peaks, height);
  if (!first) return [];

  const windows: Array<{ staffTop: number; staffBottom: number }> = [first];
  const minGapPx = Math.max(2, height * 0.003);
  const above = peaks.filter((p) => p.y < first.staffTop - minGapPx);
  const below = peaks.filter((p) => p.y > first.staffBottom + minGapPx);

  const aboveWin = findBestStaffWindow(above, height);
  if (aboveWin) windows.push(aboveWin);
  const belowWin = findBestStaffWindow(below, height);
  if (belowWin) windows.push(belowWin);

  windows.sort((a, b) => a.staffTop - b.staffTop);
  return windows;
}

function countVerticalBridges(
  isInk: Uint8Array,
  width: number,
  gapTop: number,
  gapBottom: number,
  scanLeft: number,
  scanRight: number
): number {
  const gapH = gapBottom - gapTop + 1;
  if (gapH <= 2) return 2;

  const minClusterGap = Math.max(6, Math.round(width * 0.03));
  let clusters = 0;
  let lastBridgeX = -99999;

  for (let x = scanLeft; x <= scanRight; x++) {
    let hitRows = 0;
    for (let y = gapTop; y <= gapBottom; y++) {
      const rowBase = y * width;
      const hasInk =
        isInk[rowBase + x] ||
        (x > 0 && isInk[rowBase + x - 1]) ||
        (x + 1 < width && isInk[rowBase + x + 1]);
      if (hasInk) hitRows++;
    }
    if (hitRows / gapH >= 0.72) {
      if (x - lastBridgeX >= minClusterGap) {
        clusters++;
      }
      lastBridgeX = x;
    }
  }
  return clusters;
}

function detectSystemBarlines(
  isInk: Uint8Array,
  width: number,
  grp: RawStaff[],
  leftPx: number,
  rightPx: number
): number[] | undefined {
  const sysW = rightPx - leftPx;
  if (sysW < 24 || grp.length === 0) return undefined;

  const first = grp[0];
  const last = grp[grp.length - 1];
  const scanTop = first.staffTop;
  const scanBot = last.staffBottom;
  const fullH = scanBot - scanTop + 1;
  if (fullH < 8) return undefined;

  const isMulti = grp.length >= 2;
  const gapTop = isMulti ? Math.max(scanTop, first.staffBottom + 1) : 0;
  const gapBot = isMulti ? Math.min(scanBot, last.staffTop - 1) : -1;
  const useGap = isMulti && gapBot - gapTop >= 4;
  const gapH = useGap ? gapBot - gapTop + 1 : 0;

  const startX = Math.max(0, Math.floor(leftPx));
  const endX = Math.min(width - 1, Math.ceil(rightPx));
  const candidateXs: number[] = [];

  for (let x = startX; x <= endX; x++) {
    let fullHits = 0;
    for (let y = scanTop; y <= scanBot; y++) {
      const rowBase = y * width;
      const hit =
        isInk[rowBase + x] ||
        (x > 0 && isInk[rowBase + x - 1]) ||
        (x + 1 < width && isInk[rowBase + x + 1]);
      if (hit) fullHits++;
    }
    const fullRatio = fullHits / fullH;
    if (isMulti) {
      if (fullRatio < 0.78) continue;
      if (useGap) {
        let gapHits = 0;
        for (let y = gapTop; y <= gapBot; y++) {
          const rowBase = y * width;
          const hit =
            isInk[rowBase + x] ||
            (x > 0 && isInk[rowBase + x - 1]) ||
            (x + 1 < width && isInk[rowBase + x + 1]);
          if (hit) gapHits++;
        }
        if (gapHits / gapH < 0.80) continue;
      }
      candidateXs.push(x);
    } else if (fullRatio >= 0.85) {
      candidateXs.push(x);
    }
  }

  // Cluster adjacent candidate columns (collapses double barlines & repeat bars)
  const mergeDist = Math.max(4, Math.round(sysW * 0.025));
  const clustered: number[] = [];
  let cStart = 0;
  for (let i = 1; i <= candidateXs.length; i++) {
    if (i === candidateXs.length || candidateXs[i] - candidateXs[i - 1] > mergeDist) {
      if (i > cStart) {
        let sum = 0;
        for (let k = cStart; k < i; k++) sum += candidateXs[k];
        clustered.push(sum / (i - cStart));
      }
      cStart = i;
    }
  }

  // Anchor opening system barline past left-margin "Piano"/"Pno." label & brace if detected
  let barOriginX = leftPx;
  for (const cx of clustered) {
    if (cx >= leftPx && cx <= leftPx + sysW * 0.14) {
      barOriginX = cx;
      break;
    }
  }
  const barSpan = Math.max(1, rightPx - barOriginX);

  // Filter interior barlines: ignore brace/clef near opening line and closing line near right edge
  const minFromLeft = barSpan * 0.08;
  const minFromRight = barSpan * 0.04;
  const minSpacing = barSpan * 0.06;
  const interior: number[] = [];
  for (const cx of clustered) {
    if (cx - barOriginX < minFromLeft || rightPx - cx < minFromRight) continue;
    if (interior.length > 0 && cx - interior[interior.length - 1] < minSpacing) {
      interior[interior.length - 1] = (interior[interior.length - 1] + cx) * 0.5;
    } else {
      interior.push(cx);
    }
  }

  const bars = [barOriginX, ...interior, rightPx];
  if (bars.length < 2 || bars.length > 17) return undefined;
  return bars.map((bx) => round4(bx / width));
}

/**
 * Pure, DOM-free grand-staff system detector (v2) using horizontal ink projections,
 * 5-line staff periodicity checks, vertical barline/brace bridging, and outlier filtering.
 * Designed to reject centered titles, composers, footers, and copyright border boxes.
 */
export function detectPageSystems(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number
): SystemBox[] {
  if (width < 64 || height < 64 || rgba.length < width * height * 4) {
    return [];
  }

  // Crop outer 3% border to ignore dark scanner edges
  const xMin = Math.floor(width * 0.03);
  const xMax = Math.ceil(width * 0.97);
  const yMin = Math.floor(height * 0.03);
  const yMax = Math.ceil(height * 0.97);
  const innerW = Math.max(1, xMax - xMin);

  // Build grayscale & chroma buffers plus histogram for 85th-percentile paper luminance
  const lum = new Uint8Array(width * height);
  const chromaBuf = new Uint8Array(width * height);
  const hist = new Uint32Array(256);
  for (let y = yMin; y < yMax; y++) {
    const rowOff = y * width;
    for (let x = xMin; x < xMax; x++) {
      const p = (rowOff + x) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const l = (77 * r + 150 * g + 29 * b) >> 8;
      const hi = r >= g ? (r >= b ? r : b) : (g >= b ? g : b);
      const lo = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
      lum[rowOff + x] = l;
      chromaBuf[rowOff + x] = hi - lo;
      hist[l]++;
    }
  }

  const totalSamples = (yMax - yMin) * innerW;
  const target85 = Math.floor(totalSamples * 0.85);
  let cum = 0;
  let bgLum = 250;
  for (let v = 0; v < 256; v++) {
    cum += hist[v];
    if (cum >= target85) {
      bgLum = v;
      break;
    }
  }
  const threshold = Math.max(30, bgLum - 45);

  // Safety guard: keep ink on tinted/sepia scans where <25% of dark pixels are neutral gray
  let rawDarkCount = 0;
  let neutralDarkCount = 0;
  for (let y = yMin; y < yMax; y++) {
    const rowOff = y * width;
    for (let x = xMin; x < xMax; x++) {
      const idx = rowOff + x;
      if (lum[idx] < threshold) {
        rawDarkCount++;
        if (chromaBuf[idx] <= MAX_INK_CHROMA) neutralDarkCount++;
      }
    }
  }
  const chromaBypassed = rawDarkCount > 0 && neutralDarkCount < rawDarkCount * 0.25;

  // Binary ink mask & row/quarter projections
  const isInk = new Uint8Array(width * height);
  const rowDensity = new Float32Array(height);
  const qDensity = [
    new Float32Array(height),
    new Float32Array(height),
    new Float32Array(height),
    new Float32Array(height),
  ];
  const quarterW = Math.max(1, innerW / 4);

  for (let y = yMin; y < yMax; y++) {
    const rowOff = y * width;
    let totalDark = 0;
    const qDark = [0, 0, 0, 0];
    for (let x = xMin; x < xMax; x++) {
      const idx = rowOff + x;
      if (lum[idx] < threshold && (chromaBypassed || chromaBuf[idx] <= MAX_INK_CHROMA)) {
        isInk[idx] = 1;
        totalDark++;
        const q = Math.min(3, Math.floor((x - xMin) / quarterW));
        qDark[q]++;
      }
    }
    rowDensity[y] = totalDark / innerW;
    for (let q = 0; q < 4; q++) {
      qDensity[q][y] = qDark[q] / quarterW;
    }
  }

  // Vertical smoothing tuned to group 5 thin staff lines without merging footers
  const smoothR = Math.max(2, Math.round(height * 0.0055));
  const isStaffRow = new Uint8Array(height);
  for (let y = yMin; y < yMax; y++) {
    const lo = Math.max(yMin, y - smoothR);
    const hi = Math.min(yMax - 1, y + smoothR);
    const count = hi - lo + 1;

    let localPeak = 0;
    for (let k = lo; k <= hi; k++) {
      if (rowDensity[k] > localPeak) localPeak = rowDensity[k];
    }

    let activeQuarters = 0;
    let q0Avg = 0;
    for (let q = 0; q < 4; q++) {
      let sum = 0;
      const arr = qDensity[q];
      for (let k = lo; k <= hi; k++) sum += arr[k];
      const avg = sum / count;
      if (q === 0) q0Avg = avg;
      if (avg >= 0.035) activeQuarters++;
    }

    // Keep full-width staves, indented first systems (Q1+Q2+Q3), and short left-aligned codas (Q0+Q1),
    // while rejecting centered titles (Q1+Q2 only) and right-aligned composers (Q2+Q3 only).
    if (localPeak >= 0.22 && (activeQuarters >= 3 || (activeQuarters >= 2 && q0Avg >= 0.035))) {
      isStaffRow[y] = 1;
    }
  }

  // Merge vertical gaps <= 1.05% of page height into staff intervals
  const maxStaffGap = Math.max(3, Math.round(height * 0.0105));
  const rawIntervals: Array<{ top: number; bottom: number }> = [];
  let inRun = false;
  let runStart = 0;
  let gapCount = 0;
  let lastInkY = 0;

  for (let y = yMin; y < yMax; y++) {
    if (isStaffRow[y]) {
      if (!inRun) {
        inRun = true;
        runStart = y;
      }
      lastInkY = y;
      gapCount = 0;
    } else if (inRun) {
      gapCount++;
      if (gapCount > maxStaffGap) {
        rawIntervals.push({ top: runStart, bottom: lastInkY });
        inRun = false;
      }
    }
  }
  if (inRun) {
    rawIntervals.push({ top: runStart, bottom: lastInkY });
  }

  const minStaffH = Math.max(6, height * 0.016);
  const maxStaffH = height * 0.22;
  const minStaffW = width * 0.35;
  const maxHorizGap = Math.max(4, Math.round(width * 0.02));
  const minHorizRunW = Math.max(8, Math.round(width * 0.05));
  const minPeakDist = Math.max(2, Math.round(height * 0.0035));

  const staves: RawStaff[] = [];
  for (const iv of rawIntervals) {
    const h = iv.bottom - iv.top + 1;
    if (h < minStaffH || h > maxStaffH) continue;

    // Require horizontally continuous staff-line peaks to reject broken-stroke text & footer boxes
    const peaks = extractContinuousStaffLinePeaks(
      rowDensity,
      isInk,
      iv.top,
      iv.bottom,
      minPeakDist,
      xMin,
      xMax,
      width,
      height
    );
    if (peaks.length < 4) continue;

    // Recover 1 or 2 regular 4/5-line staves (splits narrow-gap grand staves merged into one interval)
    const windows = findStaffWindowsInInterval(peaks, height);
    if (windows.length === 0) continue;

    for (const { staffTop, staffBottom } of windows) {
      // Scan horizontal column dark pixel counts strictly inside trimmed staff-line band
      const colActive = new Uint8Array(width);
      for (let x = xMin; x < xMax; x++) {
        let dark = 0;
        for (let y = staffTop; y <= staffBottom; y++) {
          dark += isInk[y * width + x];
        }
        if (dark >= 3) colActive[x] = 1;
      }

      // Group active columns bridging small gaps <= 2% width
      const runs: Array<{ left: number; right: number }> = [];
      let hInRun = false;
      let hStart = 0;
      let hLast = 0;
      let hGap = 0;
      for (let x = xMin; x < xMax; x++) {
        if (colActive[x]) {
          if (!hInRun) {
            hInRun = true;
            hStart = x;
          }
          hLast = x;
          hGap = 0;
        } else if (hInRun) {
          hGap++;
          if (hGap > maxHorizGap) {
            runs.push({ left: hStart, right: hLast });
            hInRun = false;
          }
        }
      }
      if (hInRun) runs.push({ left: hStart, right: hLast });

      const significant = runs.filter((r) => r.right - r.left + 1 >= minHorizRunW);
      if (significant.length === 0) continue;

      const sLeft = significant[0].left;
      const sRight = significant[significant.length - 1].right;
      if (sRight - sLeft < minStaffW) continue;

      // Reject narrow centered blocks (titles/subtitles) and right-aligned text blocks
      if (sLeft > width * 0.22 && sRight < width * 0.80) continue;
      if (sLeft > width * 0.28) continue;

      staves.push({
        top: staffTop,
        bottom: staffBottom,
        staffTop,
        staffBottom,
        left: sLeft,
        right: sRight,
      });
    }
  }

  if (staves.length === 0) return [];

  // Group individual staves into grand-staff systems using vertical barline/brace bridges
  const maxSystemGap = height * 0.14;
  const groups: RawStaff[][] = [[staves[0]]];
  for (let i = 1; i < staves.length; i++) {
    const prev = staves[i - 1];
    const curr = staves[i];
    const curGroup = groups[groups.length - 1];
    const gapH = curr.top - prev.bottom - 1;

    let shouldMerge = false;
    if (gapH <= maxSystemGap && curGroup.length < 3) {
      const scanLeft = Math.max(xMin, Math.min(prev.left, curr.left) - 4);
      const scanRight = Math.min(xMax - 1, Math.max(prev.right, curr.right) + 4);
      const bridges = countVerticalBridges(
        isInk,
        width,
        prev.bottom + 1,
        curr.top - 1,
        scanLeft,
        scanRight
      );
      if (bridges >= 2 && (curGroup.length < 2 || bridges >= 3)) {
        shouldMerge = true;
      }
    }

    if (shouldMerge) {
      curGroup.push(curr);
    } else {
      groups.push([curr]);
    }
  }

  // Fallback even-odd grand-staff pairing if vertical bridges were all too faint/broken
  let finalGroups = groups;
  if (
    groups.length === staves.length &&
    staves.length >= 2 &&
    staves.length % 2 === 0
  ) {
    const evenGaps: number[] = [];
    const oddGaps: number[] = [];
    for (let i = 0; i < staves.length - 1; i++) {
      const gap = staves[i + 1].top - staves[i].bottom;
      if (i % 2 === 0) evenGaps.push(gap);
      else oddGaps.push(gap);
    }
    const meanEven = evenGaps.reduce((a, b) => a + b, 0) / evenGaps.length;
    const meanOdd =
      oddGaps.length > 0 ? oddGaps.reduce((a, b) => a + b, 0) / oddGaps.length : Infinity;

    if (
      (staves.length === 2 && meanEven <= height * 0.12) ||
      (oddGaps.length > 0 && meanEven < 0.82 * meanOdd)
    ) {
      finalGroups = [];
      for (let i = 0; i < staves.length; i += 2) {
        finalGroups.push([staves[i], staves[i + 1]]);
      }
    }
  }

  // Grand-staff outlier filter: reject stray single-staff false positives when page has paired systems
  const multiGroups = finalGroups.filter((g) => g.length >= 2);
  if (multiGroups.length >= 2) {
    const heights = multiGroups
      .map((g) => Math.max(...g.map((s) => s.bottom)) - Math.min(...g.map((s) => s.top)))
      .sort((a, b) => a - b);
    const mid = Math.floor(heights.length / 2);
    const medianMultiH =
      heights.length % 2 === 1 ? heights[mid] : (heights[mid - 1] + heights[mid]) / 2;

    finalGroups = finalGroups.filter((g) => {
      if (g.length >= 2) return true;
      const gh = Math.max(...g.map((s) => s.bottom)) - Math.min(...g.map((s) => s.top));
      return gh >= 0.58 * medianMultiH;
    });
  }

  // Add subtle vertical padding for ledger lines and normalize to [0.01, 0.99]
  const vPad = height * 0.010;
  return finalGroups.map((grp, idx) => {
    const topPx = Math.min(...grp.map((s) => s.top)) - vPad;
    const bottomPx = Math.max(...grp.map((s) => s.bottom)) + vPad;
    const leftPx = Math.min(...grp.map((s) => s.left));
    const rightPx = Math.max(...grp.map((s) => s.right));
    const barlines = detectSystemBarlines(isInk, width, grp, leftPx, rightPx);
    return {
      system_index: idx,
      top: round4(topPx / height),
      bottom: round4(bottomPx / height),
      left: round4(leftPx / width),
      right: round4(rightPx / width),
      ...(barlines ? { barlines } : {}),
    };
  });
}
