"""
Optional Audiveris OMR microservice for Piano Studio (x86_64 fnOS).

Run via:
  docker compose --profile audiveris up -d --build

Set in `.env`:
  PIANO_AUDIVERIS_SERVICE_URL=http://audiveris:8091

Implements the same HTTP contract as `omr-service` (Homr):
  GET  /health
  GET  /logs?tail=80
  POST /cancel
  POST /recognize
  POST /render-and-recognize-page?page=N
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
import zipfile
from collections import deque
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import JSONResponse, Response

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [audiveris-service] %(message)s",
)
logger = logging.getLogger("piano.audiveris_service")

_LOG_BUFFER: deque[str] = deque(maxlen=250)
_STATE_LOCK = threading.Lock()
_RUNTIME_STATE: dict[str, Any] = {
    "busy": False,
    "stage": "idle",
    "current_task": "",
    "last_detail": "",
    "started_at": None,
}
_ACTIVE_PROC: subprocess.Popen[str] | None = None
_CANCEL_REQUESTED = False
_SINGLE_PAGE_TIMEOUT_SEC = 420


class OMRCancelledError(RuntimeError):
    """Raised when an active Audiveris recognition task is manually stopped."""


def _log(msg: str, level: str = "info") -> None:
    clean = str(msg).rstrip()
    if not clean:
        return
    stamp = datetime.now().strftime("%H:%M:%S")
    with _STATE_LOCK:
        _LOG_BUFFER.append(f"[{stamp}] {clean}")
    getattr(logger, level, logger.info)("%s", clean)


def _get_logs(tail: int = 80) -> list[str]:
    limit = max(1, min(250, int(tail)))
    with _STATE_LOCK:
        return list(_LOG_BUFFER)[-limit:]


def _set_runtime_state(
    *,
    busy: bool | None = None,
    stage: str | None = None,
    current_task: str | None = None,
    last_detail: str | None = None,
    reset_timer: bool = False,
) -> None:
    with _STATE_LOCK:
        if busy is not None:
            _RUNTIME_STATE["busy"] = busy
        if stage is not None:
            _RUNTIME_STATE["stage"] = stage
        if current_task is not None:
            _RUNTIME_STATE["current_task"] = current_task
        if last_detail is not None:
            _RUNTIME_STATE["last_detail"] = last_detail
        if reset_timer:
            _RUNTIME_STATE["started_at"] = time.monotonic()
        elif busy is False:
            _RUNTIME_STATE["started_at"] = None


def _get_runtime_snapshot() -> dict[str, Any]:
    with _STATE_LOCK:
        started_at = _RUNTIME_STATE["started_at"]
        elapsed = round(time.monotonic() - started_at, 1) if started_at is not None else 0.0
        return {
            "busy": bool(_RUNTIME_STATE["busy"]),
            "stage": str(_RUNTIME_STATE["stage"]),
            "current_task": str(_RUNTIME_STATE["current_task"]),
            "last_detail": str(_RUNTIME_STATE["last_detail"]),
            "elapsed_sec": elapsed,
        }


def _reset_cancel_flag() -> None:
    global _CANCEL_REQUESTED
    with _STATE_LOCK:
        _CANCEL_REQUESTED = False


def _is_cancel_requested() -> bool:
    with _STATE_LOCK:
        return _CANCEL_REQUESTED


def cancel_active_task() -> dict[str, Any]:
    global _CANCEL_REQUESTED, _ACTIVE_PROC
    killed = False
    with _STATE_LOCK:
        _CANCEL_REQUESTED = True
        proc = _ACTIVE_PROC
    if proc is not None:
        try:
            if proc.poll() is None:
                proc.kill()
                killed = True
        except Exception:
            killed = False
    _log(f"[control] 收到手动停止指令 (killed_active_process={killed})", level="warning")
    if killed:
        _set_runtime_state(last_detail="收到手动停止指令，正在终止 Audiveris 进程...")
    return {"ok": True, "killed_active_process": killed}


def _find_audiveris_bin() -> str | None:
    for candidate in (
        "Audiveris",
        "audiveris",
        "/opt/audiveris/bin/Audiveris",
        "/usr/bin/Audiveris",
        "/usr/local/bin/Audiveris",
    ):
        found = shutil.which(candidate)
        if found:
            return found
        if candidate.startswith("/") and Path(candidate).is_file():
            return candidate
    return None


def _extract_musicxml_from_output(out_dir: Path) -> str | None:
    """Extract MusicXML text from Audiveris exported .mxl / .xml / .musicxml files."""
    if not out_dir.exists():
        return None
    for pattern in ("*.musicxml", "*.xml"):
        files = sorted(out_dir.rglob(pattern))
        for p in files:
            if "META-INF" in p.parts:
                continue
            txt = p.read_text(encoding="utf-8", errors="replace")
            if "<score-partwise" in txt or "<score-timewise" in txt:
                return txt
    for mxl_path in sorted(out_dir.rglob("*.mxl")):
        try:
            with zipfile.ZipFile(mxl_path, "r") as zf:
                xml_names = [
                    n
                    for n in zf.namelist()
                    if n.lower().endswith((".xml", ".musicxml")) and "meta-inf" not in n.lower()
                ]
                for name in xml_names:
                    txt = zf.read(name).decode("utf-8", errors="replace")
                    if "<score-partwise" in txt or "<score-timewise" in txt:
                        return txt
        except Exception as exc:
            _log(f"读取 MXL 失败 ({mxl_path.name}): {exc}", level="warning")
    return None


def _assess_musicxml_quality(xml_text: str) -> dict[str, Any]:
    """Detect single-staff collapse or severe empty-measure drops in a single-page MusicXML."""
    try:
        root = ET.fromstring(xml_text)
    except Exception:
        return {
            "measures": 0,
            "notes": 0,
            "empty_measures": 0,
            "systems_with_two_staves": 0,
            "systems_with_one_staff": 0,
            "degraded": True,
        }

    measures = root.findall(".//part/measure")
    total_measures = len(measures)
    total_notes = 0
    empty_measures = 0
    system_staves: list[set[str]] = []
    cur_staves: set[str] | None = None

    for idx, m in enumerate(measures):
        has_new_system = idx == 0 or any(
            p.attrib.get("new-system") == "yes" for p in m.findall("print")
        )
        if has_new_system:
            if cur_staves is not None:
                system_staves.append(cur_staves)
            cur_staves = set()
        assert cur_staves is not None

        m_notes = 0
        for note in m.findall("note"):
            staff_el = note.find("staff")
            staff_id = (staff_el.text or "1").strip() if staff_el is not None else "1"
            cur_staves.add(staff_id)
            if note.find("rest") is None and note.find("pitch") is not None:
                m_notes += 1
        total_notes += m_notes
        if m_notes == 0:
            empty_measures += 1

    if cur_staves is not None:
        system_staves.append(cur_staves)

    sys_two = sum(1 for st in system_staves if len(st) >= 2)
    sys_one = sum(1 for st in system_staves if len(st) == 1)
    degraded = (sys_two >= 1 and sys_one >= 1) or (
        total_measures >= 2
        and (total_notes < total_measures * 2 or empty_measures >= max(2, total_measures // 2))
    )
    return {
        "measures": total_measures,
        "notes": total_notes,
        "empty_measures": empty_measures,
        "systems_with_two_staves": sys_two,
        "systems_with_one_staff": sys_one,
        "degraded": degraded,
    }


def _detect_five_line_staff_bands(
    row_dark_counts: list[int],
    width: int,
    height: int,
    staff_line_row_ratio: float = 0.35,
) -> list[tuple[int, int]]:
    """
    Detect vertical pixel bands [y_top, y_bottom] belonging to 5-line staves
    using regular 5-line spacing checks to exclude dense Jianpu/text/header rows.
    """
    if width <= 0 or height <= 0 or not row_dark_counts:
        return []

    min_row_dark = max(8, int(width * staff_line_row_ratio))
    staff_rows = [y for y, count in enumerate(row_dark_counts) if count >= min_row_dark]
    if not staff_rows:
        return []

    segments: list[tuple[int, int]] = []
    cur_start = staff_rows[0]
    cur_end = staff_rows[0]
    for y in staff_rows[1:]:
        if y <= cur_end + 1:
            cur_end = y
        else:
            segments.append((cur_start, cur_end))
            cur_start = y
            cur_end = y
    segments.append((cur_start, cur_end))

    max_thick = max(6, int(height * 0.006))
    thin_segs = [(a, b) for a, b in segments if (b - a + 1) <= max_thick]
    if len(thin_segs) < 5:
        return []

    merge_gap = max(6, int(height * 0.058))
    groups: list[list[tuple[int, int]]] = []
    cur_group: list[tuple[int, int]] = [thin_segs[0]]
    for seg in thin_segs[1:]:
        if seg[0] - cur_group[-1][1] <= merge_gap:
            cur_group.append(seg)
        else:
            groups.append(cur_group)
            cur_group = [seg]
    groups.append(cur_group)

    min_gap = max(2.5, height * 0.0022)
    max_gap = height * 0.025

    def _has_regular_five_lines(segs: list[tuple[int, int]]) -> bool:
        if len(segs) < 5:
            return False
        centers = [(a + b) * 0.5 for a, b in segs]
        for i in range(len(centers) - 4):
            gaps = [centers[i + k + 1] - centers[i + k] for k in range(4)]
            lo_g = min(gaps)
            hi_g = max(gaps)
            if lo_g >= min_gap and hi_g <= max_gap and hi_g <= lo_g * 1.65:
                return True
        return False

    base_pad_top = int(height * 0.032)
    base_pad_bottom = int(height * 0.028)
    max_pad_top = int(height * 0.050)
    max_pad_bottom = int(height * 0.038)
    quiet_row_max = max(3, int(width * 0.008))
    dense_row_min = max(8, int(width * 0.05))

    def _expand_up(start_y: int) -> int:
        limit = max(0, start_y - max_pad_top)
        base_limit = max(0, start_y - base_pad_top)
        quiet_streak = 0
        best_y = start_y
        for y in range(start_y - 1, limit - 1, -1):
            cnt = row_dark_counts[y]
            if cnt <= quiet_row_max:
                quiet_streak += 1
                best_y = y
                if y < base_limit and quiet_streak >= 5:
                    break
            else:
                if quiet_streak >= 3 and cnt >= dense_row_min:
                    break
                quiet_streak = 0
                best_y = y
        if best_y > base_limit:
            return base_limit
        return best_y

    def _expand_down(end_y: int) -> int:
        limit = min(height, end_y + max_pad_bottom)
        base_limit = min(height, end_y + base_pad_bottom)
        quiet_streak = 0
        best_y = end_y
        for y in range(end_y + 1, limit):
            cnt = row_dark_counts[y]
            if cnt <= quiet_row_max:
                quiet_streak += 1
                best_y = y + 1
                if y > base_limit and quiet_streak >= 5:
                    break
            else:
                if quiet_streak >= 3 and cnt >= dense_row_min:
                    break
                quiet_streak = 0
                best_y = y + 1
        if best_y < base_limit:
            return base_limit
        return best_y

    valid_bands: list[tuple[int, int]] = []
    for segs in groups:
        if not _has_regular_five_lines(segs):
            continue
        y0 = _expand_up(segs[0][0])
        y1 = _expand_down(segs[-1][1])
        if valid_bands and y0 <= valid_bands[-1][1]:
            valid_bands[-1] = (valid_bands[-1][0], max(valid_bands[-1][1], y1))
        else:
            valid_bands.append((y0, y1))

    return valid_bands


def _prepare_color_stripped_fallback(
    src_path: Path,
    dst_path: Path,
    max_chroma: int = 42,
    max_lum: int = 235,
) -> None:
    """Create a grayscale fallback image with colored annotations stripped (no vertical band cropping)."""
    try:
        from PIL import Image

        with Image.open(src_path) as img:
            rgb = img.convert("RGB")
            w, h = rgb.size
            raw = rgb.tobytes()

        total = w * h
        raw_dark = 0
        neutral_dark = 0
        for i in range(total):
            b0 = i * 3
            r, g, b = raw[b0], raw[b0 + 1], raw[b0 + 2]
            lum = (r * 77 + g * 150 + b * 29) >> 8
            if lum <= 215:
                raw_dark += 1
                if (max(r, g, b) - min(r, g, b)) <= max_chroma:
                    neutral_dark += 1

        chroma_bypassed = raw_dark > 0 and neutral_dark < (raw_dark * 0.25)
        gray = bytearray([255]) * total
        for i in range(total):
            b0 = i * 3
            r, g, b = raw[b0], raw[b0 + 1], raw[b0 + 2]
            lum = (r * 77 + g * 150 + b * 29) >> 8
            if lum <= max_lum and (chroma_bypassed or (max(r, g, b) - min(r, g, b)) <= max_chroma):
                gray[i] = lum

        dst_path.parent.mkdir(parents=True, exist_ok=True)
        Image.frombytes("L", (w, h), bytes(gray)).save(dst_path, format="PNG")
    except Exception:
        dst_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_path, dst_path)


def _soft_clean_image(
    src_path: Path,
    dst_path: Path,
    max_chroma: int = 42,
    max_lum: int = 215,
    isolate_staves: bool = True,
) -> None:
    """Suppress colored teaching annotations, light watermarks, borders, and non-staff text/Jianpu rows."""
    from PIL import Image

    with Image.open(src_path) as img:
        rgb = img.convert("RGB")
        w, h = rgb.size
        raw = rgb.tobytes()

    total = w * h
    raw_dark = 0
    neutral_dark = 0
    for i in range(total):
        b0 = i * 3
        r, g, b = raw[b0], raw[b0 + 1], raw[b0 + 2]
        lum = (r * 77 + g * 150 + b * 29) >> 8
        if lum <= 215:
            raw_dark += 1
            if (max(r, g, b) - min(r, g, b)) <= max_chroma:
                neutral_dark += 1

    chroma_bypassed = raw_dark > 0 and neutral_dark < (raw_dark * 0.25)
    gray_bytes = bytearray([255]) * total
    for i in range(total):
        b0 = i * 3
        r, g, b = raw[b0], raw[b0 + 1], raw[b0 + 2]
        lum = (r * 77 + g * 150 + b * 29) >> 8
        if lum <= max_lum and (chroma_bypassed or (max(r, g, b) - min(r, g, b)) <= max_chroma):
            gray_bytes[i] = lum

    # Strip outer solid dark letterbox borders along left/right edges
    max_cols = max(1, int(w * 0.08))
    min_col_dark = int(h * 0.85)

    def _is_dark_col(x: int) -> bool:
        dark = 0
        for y in range(h):
            if gray_bytes[y * w + x] <= 185:
                dark += 1
        return dark >= min_col_dark

    left_end = 0
    while left_end < max_cols and _is_dark_col(left_end):
        left_end += 1
    right_start = w
    while w - right_start < max_cols and right_start > left_end and _is_dark_col(right_start - 1):
        right_start -= 1
    if left_end > 0 or right_start < w:
        for y in range(h):
            row = y * w
            for x in range(left_end):
                gray_bytes[row + x] = 255
            for x in range(right_start, w):
                gray_bytes[row + x] = 255

    if isolate_staves:
        row_dark_counts = [
            sum(1 for v in gray_bytes[y * w : (y + 1) * w] if v <= 215)
            for y in range(h)
        ]
        bands = _detect_five_line_staff_bands(row_dark_counts, w, h)
        if bands:
            keep_rows = bytearray([0]) * h
            for y0, y1 in bands:
                for y in range(max(0, y0), min(h, y1)):
                    keep_rows[y] = 1
            white_row = bytes([255]) * w
            for y in range(h):
                if not keep_rows[y]:
                    gray_bytes[y * w : (y + 1) * w] = white_row

    dst_path.parent.mkdir(parents=True, exist_ok=True)
    Image.frombytes("L", (w, h), bytes(gray_bytes)).save(dst_path, format="PNG")


def _run_audiveris_single_image(img_path: Path, work_dir: Path, audiveris_bin: str) -> tuple[str | None, str]:
    """Run Audiveris CLI in headless batch mode on a single PNG and return (musicxml|None, summary)."""
    global _ACTIVE_PROC
    if _is_cancel_requested():
        raise OMRCancelledError("已手动停止识别")

    out_dir = work_dir / f"aud_out_{int(time.monotonic() * 1000)}"
    out_dir.mkdir(parents=True, exist_ok=True)
    data_dir = Path(os.getenv("AUDIVERIS_DATA_DIR", "/models/audiveris"))
    try:
        data_dir.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass

    env = os.environ.copy()
    env.setdefault("JAVA_TOOL_OPTIONS", "-Djava.awt.headless=true")
    cmd = [
        audiveris_bin,
        "-batch",
        "-export",
        "-output",
        str(out_dir),
        str(img_path),
    ]
    _log(f"[audiveris] 启动: {' '.join(cmd)}")
    _set_runtime_state(
        busy=True,
        stage="audiveris",
        current_task=img_path.name,
        last_detail=f"Audiveris 正在识别 {img_path.name}...",
    )
    t0 = time.monotonic()
    lines: list[str] = []
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env=env,
        bufsize=1,
    )
    with _STATE_LOCK:
        _ACTIVE_PROC = proc
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            clean = line.rstrip()
            if clean:
                lines.append(clean)
                if len(lines) > 200:
                    lines.pop(0)
                if any(k in clean for k in ("WARN", "ERROR", "Exported", "Sheets", "Transcribed")):
                    _log(f"[audiveris] {clean[:220]}")
            if _is_cancel_requested():
                proc.kill()
                raise OMRCancelledError("已手动停止识别")
            if time.monotonic() - t0 > _SINGLE_PAGE_TIMEOUT_SEC:
                proc.kill()
                raise RuntimeError(f"Audiveris 单页识别超时（>{_SINGLE_PAGE_TIMEOUT_SEC}s）")
        rc = proc.wait(timeout=15)
    finally:
        with _STATE_LOCK:
            if _ACTIVE_PROC is proc:
                _ACTIVE_PROC = None

    if _is_cancel_requested():
        raise OMRCancelledError("已手动停止识别")

    xml_text = _extract_musicxml_from_output(out_dir)
    summary = (lines[-1][:220] if lines else f"rc={rc}")
    dt = time.monotonic() - t0
    if xml_text:
        _log(f"[audiveris] 完成 ({img_path.name}, xml={len(xml_text)} chars, {dt:.1f}s)")
        return xml_text, summary
    _log(f"[audiveris] 未导出 MusicXML ({img_path.name}, rc={rc}, {dt:.1f}s): {summary}", level="warning")
    return None, summary


def _render_and_recognize_pdf_page_sync(pdf_bytes: bytes, page: int) -> dict[str, Any]:
    audiveris_bin = _find_audiveris_bin()
    if not audiveris_bin:
        raise HTTPException(status_code=503, detail="容器内未找到 Audiveris 可执行文件")

    _reset_cancel_flag()
    t0 = time.monotonic()
    _set_runtime_state(
        busy=True,
        stage="pdftoppm",
        current_task=f"第 {page} 页",
        last_detail=f"正在渲染第 {page} 页 (300 DPI)...",
        reset_timer=True,
    )
    try:
        with tempfile.TemporaryDirectory(prefix="audiveris_page_") as tmp:
            work = Path(tmp)
            pdf_path = work / "input.pdf"
            pdf_path.write_bytes(pdf_bytes)
            raw_dir = work / "raw"
            raw_dir.mkdir(parents=True, exist_ok=True)
            proc = subprocess.run(
                [
                    "pdftoppm",
                    "-png",
                    "-r",
                    "300",
                    "-f",
                    str(page),
                    "-l",
                    str(page),
                    str(pdf_path),
                    str(raw_dir / "page"),
                ],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if proc.returncode != 0:
                raise HTTPException(
                    status_code=400, detail=f"pdftoppm 失败: {(proc.stderr or proc.stdout)[:300]}"
                )
            raw_pngs = sorted(
                raw_dir.glob("page-*.png"),
                key=lambda p: (
                    int(m.group(1)) if (m := re.search(r"-(\d+)\.png$", p.name)) else 0,
                    p.name,
                ),
            )
            if not raw_pngs:
                return {"engine": "audiveris-v1", "page": page, "empty": True, "musicxml": "", "detail": "PDF 未渲染出页面"}

            clean_png = work / f"clean-page-{page}.png"
            _soft_clean_image(raw_pngs[0], clean_png)
            xml_text, summary_1 = _run_audiveris_single_image(clean_png, work, audiveris_bin)
            used_fallback = False

            if xml_text is None and not _is_cancel_requested():
                _log(f"[audiveris] 第 {page} 页预处理图未导出结果，尝试去色全页回退重试...", level="warning")
                fallback_png = work / f"fallback-page-{page}.png"
                _prepare_color_stripped_fallback(raw_pngs[0], fallback_png)
                xml_text, summary_2 = _run_audiveris_single_image(fallback_png, work, audiveris_bin)
                if xml_text is None:
                    return {
                        "engine": "audiveris-v1",
                        "page": page,
                        "empty": True,
                        "musicxml": "",
                        "detail": f"预处理图: {summary_1}; 去色回退: {summary_2}",
                    }
                used_fallback = True
            elif xml_text is not None and not _is_cancel_requested():
                q1 = _assess_musicxml_quality(xml_text)
                if q1["degraded"]:
                    fallback_png = work / f"fallback-page-{page}.png"
                    _prepare_color_stripped_fallback(raw_pngs[0], fallback_png)
                    raw_xml, _ = _run_audiveris_single_image(fallback_png, work, audiveris_bin)
                    if raw_xml is not None:
                        q2 = _assess_musicxml_quality(raw_xml)
                        s1 = (q1["systems_with_two_staves"], q1["notes"], -q1["empty_measures"])
                        s2 = (q2["systems_with_two_staves"], q2["notes"], -q2["empty_measures"])
                        if s2 > s1:
                            xml_text = raw_xml
                            used_fallback = True

            if xml_text is None:
                return {"engine": "audiveris-v1", "page": page, "empty": True, "musicxml": "", "detail": summary_1}

            _log(f"[task] 第 {page} 页完成 (总耗时 {time.monotonic() - t0:.1f}s, fallback={used_fallback})")
            res: dict[str, Any] = {
                "engine": "audiveris-v1",
                "page": page,
                "empty": False,
                "musicxml": xml_text,
            }
            if used_fallback:
                res["used_fallback"] = True
            return res
    finally:
        _set_runtime_state(busy=False, stage="idle", current_task="")


def _merge_musicxml_pages(xml_chunks: list[str]) -> str:
    if not xml_chunks:
        return ""
    if len(xml_chunks) == 1:
        return xml_chunks[0]
    base_root = ET.fromstring(xml_chunks[0])
    base_part = base_root.find(".//part")
    if base_part is None:
        return xml_chunks[0]
    m_num = len(base_part.findall("measure"))
    for chunk in xml_chunks[1:]:
        try:
            root = ET.fromstring(chunk)
            part = root.find(".//part")
            if part is None:
                continue
            for idx, m in enumerate(part.findall("measure")):
                m_num += 1
                m.set("number", str(m_num))
                if idx == 0:
                    pr = m.find("print")
                    if pr is None:
                        pr = ET.Element("print")
                        m.insert(0, pr)
                    pr.set("new-page", "yes")
                base_part.append(m)
        except Exception:
            continue
    return ET.tostring(base_root, encoding="unicode", xml_declaration=True)


def _recognize_images_sync(payloads: list[tuple[str, bytes]]) -> tuple[int, str]:
    audiveris_bin = _find_audiveris_bin()
    if not audiveris_bin:
        raise HTTPException(status_code=503, detail="容器内未找到 Audiveris 可执行文件")
    _reset_cancel_flag()
    _set_runtime_state(busy=True, stage="audiveris", current_task="批量图片", reset_timer=True)
    xml_pages: list[str] = []
    try:
        with tempfile.TemporaryDirectory(prefix="audiveris_imgs_") as tmp:
            work = Path(tmp)
            for name, data in payloads:
                img_path = work / name
                img_path.write_bytes(data)
                xml_text, _ = _run_audiveris_single_image(img_path, work, audiveris_bin)
                if xml_text:
                    xml_pages.append(xml_text)
        if not xml_pages:
            raise HTTPException(status_code=422, detail="Audiveris 未能从上传图片中导出任何 MusicXML")
        return len(xml_pages), _merge_musicxml_pages(xml_pages)
    finally:
        _set_runtime_state(busy=False, stage="idle", current_task="")


app = FastAPI(title="Piano Studio Audiveris OMR Service", version="1.0.0")


@app.get("/health")
def health():
    bin_path = _find_audiveris_bin()
    runtime = _get_runtime_snapshot()
    return {
        "status": "ok" if bin_path else "degraded",
        "engine": "audiveris-v1",
        "audiveris_installed": bool(bin_path),
        "audiveris_bin": bin_path or "",
        "pdftoppm_installed": shutil.which("pdftoppm") is not None,
        "models_dir": os.getenv("AUDIVERIS_DATA_DIR", "/models/audiveris"),
        "models_ready": bool(bin_path),
        "models_present": 1 if bin_path else 0,
        "models_total": 1,
        "missing_models": [] if bin_path else ["Audiveris"],
        **runtime,
    }


@app.get("/logs")
def get_logs(tail: int = Query(default=80, ge=1, le=250)):
    runtime = _get_runtime_snapshot()
    return {
        **runtime,
        "logs": _get_logs(tail),
    }


@app.post("/cancel")
def cancel():
    return JSONResponse(cancel_active_task())


@app.post("/recognize")
async def recognize(files: list[UploadFile] = File(...)):
    if not files:
        raise HTTPException(status_code=400, detail="请至少上传一张乐谱图片")
    payloads = [(f"page-{idx:03d}.png", await up.read()) for idx, up in enumerate(files, start=1)]
    try:
        page_count, musicxml = await asyncio.to_thread(_recognize_images_sync, payloads)
    except OMRCancelledError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        _log(f"/recognize 异常: {exc}", level="error")
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return JSONResponse({"engine": "audiveris-v1", "pages": page_count, "musicxml": musicxml})


@app.post("/render-and-recognize-page")
async def render_and_recognize_page(
    pdf_file: UploadFile = File(...),
    page: int = Query(..., ge=1, le=200),
):
    pdf_bytes = await pdf_file.read()
    try:
        result = await asyncio.to_thread(_render_and_recognize_pdf_page_sync, pdf_bytes, page)
    except OMRCancelledError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        _log(f"/render-and-recognize-page (p={page}) 异常: {exc}", level="error")
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return JSONResponse(result)


def _render_single_page_png_bytes(pdf_bytes: bytes, page: int, dpi: int) -> bytes:
    """Render a single PDF page to PNG bytes without mutating busy/cancel runtime flags."""
    if shutil.which("pdftoppm") is None:
        raise HTTPException(status_code=503, detail="容器内未安装 pdftoppm")
    with tempfile.TemporaryDirectory(prefix="audiveris_render_") as tmp:
        work = Path(tmp)
        pdf_path = work / "input.pdf"
        pdf_path.write_bytes(pdf_bytes)
        raw_dir = work / "raw"
        raw_dir.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(
            [
                "pdftoppm",
                "-png",
                "-r",
                str(int(dpi)),
                "-f",
                str(int(page)),
                "-l",
                str(int(page)),
                str(pdf_path),
                str(raw_dir / "page"),
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if proc.returncode != 0:
            raise HTTPException(
                status_code=400,
                detail=f"pdftoppm 失败: {(proc.stderr or proc.stdout)[:300]}",
            )
        raw_pngs = sorted(
            raw_dir.glob("page-*.png"),
            key=lambda p: (
                int(m.group(1)) if (m := re.search(r"-(\d+)\.png$", p.name)) else 0,
                p.name,
            ),
        )
        if not raw_pngs:
            raise HTTPException(status_code=404, detail=f"PDF 第 {page} 页未渲染出图像")
        return raw_pngs[0].read_bytes()


@app.post("/render-page")
async def render_page(
    pdf_file: UploadFile = File(...),
    page: int = Query(..., ge=1, le=200),
    dpi: int = Query(default=180, ge=72, le=300),
):
    pdf_bytes = await pdf_file.read()
    try:
        png_bytes = await asyncio.to_thread(_render_single_page_png_bytes, pdf_bytes, page, dpi)
    except HTTPException:
        raise
    except Exception as exc:
        _log(f"/render-page (p={page}) 异常: {exc}", level="error")
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return Response(content=png_bytes, media_type="image/png")

