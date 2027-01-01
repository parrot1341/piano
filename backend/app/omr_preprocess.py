"""
Dual-notation teaching score preprocessor for OMR (Homr / oemer / Audiveris).

Removes:
  1. Colored teaching annotations (orange / green / pink / blue) via chroma filter
  2. Light-gray watermarks & anti-aliasing halos via luminance threshold
  3. Optionally masks out paired Jianpu lines below each five-line grand staff

Uses pure Python + lazy Pillow (`PIL`) so unit tests run cleanly without OpenCV/NumPy.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class PreprocessConfig:
    # Maximum RGB channel spread (max - min) to be considered neutral music ink
    max_chroma: int = 42
    # Maximum perceived luminance (0..255) to keep as black ink (drops light-gray watermarks)
    max_luminance: int = 185
    # Strip solid dark screenshot letterbox margins along the left/right edges
    strip_dark_borders: bool = True
    # When True, detect grand-staff bands and white-out non-staff regions (e.g. Jianpu rows)
    isolate_staff_bands: bool = True
    # Minimum horizontal dark-pixel ratio on a row to count as a staff line
    staff_line_row_ratio: float = 0.28
    # Maximum vertical gap (as fraction of page height) to merge lines belonging to one grand staff
    grand_staff_merge_gap_ratio: float = 0.058
    # Minimum height (as fraction of page height) of a valid grand-staff band
    min_band_height_ratio: float = 0.045
    # Padding added above/below each detected grand staff (as fraction of page height)
    pad_top_ratio: float = 0.024
    pad_bottom_ratio: float = 0.022


@dataclass(frozen=True)
class CleanStats:
    width: int
    height: int
    total_pixels: int
    kept_ink_pixels: int
    removed_color_pixels: int
    removed_watermark_pixels: int
    staff_bands: list[tuple[int, int]]

    @property
    def kept_ink_ratio(self) -> float:
        return round(self.kept_ink_pixels / max(1, self.total_pixels), 4)

    @property
    def removed_color_ratio(self) -> float:
        return round(self.removed_color_pixels / max(1, self.total_pixels), 4)

    @property
    def removed_watermark_ratio(self) -> float:
        return round(self.removed_watermark_pixels / max(1, self.total_pixels), 4)

    def to_dict(self) -> dict[str, Any]:
        return {
            "width": self.width,
            "height": self.height,
            "kept_ink_ratio": self.kept_ink_ratio,
            "removed_color_ratio": self.removed_color_ratio,
            "removed_watermark_ratio": self.removed_watermark_ratio,
            "staff_band_count": len(self.staff_bands),
            "staff_bands": [[t, b] for t, b in self.staff_bands],
        }


def clean_rgb_bytes_to_mask(
    rgb_bytes: bytes,
    width: int,
    height: int,
    config: PreprocessConfig = PreprocessConfig(),
) -> tuple[bytearray, int, int, int]:
    """
    Convert packed RGB bytes (len = width * height * 3) into a binary L mask
    (0 = dark neutral music ink, 255 = white background).

    Returns (mask_bytearray, kept_ink, removed_color, removed_watermark).
    """
    total = width * height
    if len(rgb_bytes) != total * 3:
        raise ValueError(f"Expected {total * 3} RGB bytes, got {len(rgb_bytes)}")

    mask = bytearray([255]) * total
    max_chroma = config.max_chroma
    max_lum = config.max_luminance

    kept = 0
    removed_color = 0
    removed_watermark = 0

    for i in range(total):
        base = i * 3
        r = rgb_bytes[base]
        g = rgb_bytes[base + 1]
        b = rgb_bytes[base + 2]

        hi = r if (r >= g and r >= b) else (g if g >= b else b)
        lo = r if (r <= g and r <= b) else (g if g <= b else b)
        chroma = hi - lo
        # Fast integer approximation of Rec.601 luminance
        lum = (r * 77 + g * 150 + b * 29) >> 8

        if chroma > max_chroma and lum < 238:
            removed_color += 1
        elif lum <= max_lum:
            mask[i] = 0
            kept += 1
        elif lum < 240:
            removed_watermark += 1

    return mask, kept, removed_color, removed_watermark


def detect_staff_bands_from_mask(
    mask: bytes | bytearray,
    width: int,
    height: int,
    config: PreprocessConfig = PreprocessConfig(),
) -> list[tuple[int, int]]:
    """
    Detect vertical pixel bands [y_top, y_bottom] belonging to five-line grand staves
    using horizontal dark-pixel projection, ignoring Jianpu/text/header rows.
    """
    if width <= 0 or height <= 0:
        return []

    min_row_dark = max(8, int(width * config.staff_line_row_ratio))
    staff_rows: list[int] = []

    for y in range(height):
        row_start = y * width
        row_end = row_start + width
        # In mask: 0 = ink, 255 = white -> count zeros cleanly
        dark_count = width - (sum(mask[row_start:row_end]) // 255)
        if dark_count >= min_row_dark:
            staff_rows.append(y)

    if not staff_rows:
        return []

    # Collapse adjacent dark rows into individual line centers
    line_centers: list[tuple[int, int]] = []  # (y_start, y_end)
    cur_start = staff_rows[0]
    cur_end = staff_rows[0]
    for y in staff_rows[1:]:
        if y <= cur_end + 2:
            cur_end = y
        else:
            line_centers.append((cur_start, cur_end))
            cur_start = y
            cur_end = y
    line_centers.append((cur_start, cur_end))

    # Group nearby staff lines into single grand-staff bands
    merge_gap = max(6, int(height * config.grand_staff_merge_gap_ratio))
    min_band_h = max(12, int(height * config.min_band_height_ratio))
    pad_top = int(height * config.pad_top_ratio)
    pad_bottom = int(height * config.pad_bottom_ratio)

    band_groups: list[list[tuple[int, int]]] = [[line_centers[0]]]
    for l_top, l_bot in line_centers[1:]:
        if l_top - band_groups[-1][-1][1] <= merge_gap:
            band_groups[-1].append((l_top, l_bot))
        else:
            band_groups.append([(l_top, l_bot)])

    min_gap = max(2.0, height * 0.0022)
    max_gap = height * 0.030

    def _has_regular_staff_lines(segs: list[tuple[int, int]]) -> bool:
        if len(segs) < 4:
            return False
        centers = [(a + b) * 0.5 for a, b in segs]
        for win_size, max_ratio in ((5, 1.75), (4, 1.85)):
            if len(centers) < win_size:
                continue
            for i in range(len(centers) - win_size + 1):
                gaps = [centers[i + k + 1] - centers[i + k] for k in range(win_size - 1)]
                lo_g = min(gaps)
                hi_g = max(gaps)
                if lo_g >= min_gap and hi_g <= max_gap and hi_g <= lo_g * max_ratio:
                    return True
        return False

    valid_bands: list[tuple[int, int]] = []
    for segs in band_groups:
        top = segs[0][0]
        bot = segs[-1][1]
        # Require regular 4/5-line staff spacing (tolerates 1 broken/faint line)
        # and sufficient vertical span to exclude text blocks or horizontal dividers
        if _has_regular_staff_lines(segs) and (bot - top) >= min_band_h:
            y0 = max(0, top - pad_top)
            y1 = min(height, bot + pad_bottom)
            if valid_bands and y0 <= valid_bands[-1][1]:
                valid_bands[-1] = (valid_bands[-1][0], max(valid_bands[-1][1], y1))
            else:
                valid_bands.append((y0, y1))

    return valid_bands


def strip_outer_dark_borders(
    mask: bytearray,
    width: int,
    height: int,
    dark_col_ratio: float = 0.85,
    max_border_fraction: float = 0.08,
) -> int:
    """White-out solid dark letterbox borders touching the left/right edges. Returns removed columns."""
    if width <= 0 or height <= 0:
        return 0
    max_cols = max(1, int(width * max_border_fraction))
    min_dark = int(height * dark_col_ratio)
    removed = 0

    def is_dark_col(x: int) -> bool:
        dark = 0
        for y in range(height):
            if mask[y * width + x] == 0:
                dark += 1
        return dark >= min_dark

    left_end = 0
    while left_end < max_cols and is_dark_col(left_end):
        left_end += 1

    right_start = width
    while width - right_start < max_cols and right_start > left_end and is_dark_col(right_start - 1):
        right_start -= 1

    if left_end > 0 or right_start < width:
        for y in range(height):
            row = y * width
            for x in range(left_end):
                mask[row + x] = 255
            for x in range(right_start, width):
                mask[row + x] = 255
        removed = left_end + (width - right_start)

    return removed


def apply_staff_band_mask(
    mask: bytearray,
    width: int,
    height: int,
    bands: list[tuple[int, int]],
) -> None:
    """White-out all pixels outside detected grand-staff vertical bands in place."""
    if not bands:
        return
    white_row = bytes([255]) * width
    keep = bytearray([0]) * height
    for y0, y1 in bands:
        lo = max(0, min(height, y0))
        hi = max(lo, min(height, y1))
        for y in range(lo, hi):
            keep[y] = 1
    for y in range(height):
        if not keep[y]:
            start = y * width
            mask[start : start + width] = white_row


def preprocess_teaching_score_image(
    input_path: Path,
    output_path: Path,
    config: PreprocessConfig = PreprocessConfig(),
) -> CleanStats:
    """Load an RGB/PDF-rendered image, strip colored notes & watermarks, isolate staves, and save PNG."""
    from PIL import Image

    with Image.open(input_path) as img:
        rgb = img.convert("RGB")
        width, height = rgb.size
        raw_bytes = rgb.tobytes()

    mask, kept, removed_color, removed_watermark = clean_rgb_bytes_to_mask(
        raw_bytes, width, height, config=config
    )

    if config.strip_dark_borders:
        strip_outer_dark_borders(mask, width, height)

    bands: list[tuple[int, int]] = []
    if config.isolate_staff_bands:
        bands = detect_staff_bands_from_mask(mask, width, height, config=config)
        if bands:
            apply_staff_band_mask(mask, width, height, bands)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    out_img = Image.frombytes("L", (width, height), bytes(mask))
    out_img.save(output_path, format="PNG")

    return CleanStats(
        width=width,
        height=height,
        total_pixels=width * height,
        kept_ink_pixels=kept,
        removed_color_pixels=removed_color,
        removed_watermark_pixels=removed_watermark,
        staff_bands=bands,
    )
