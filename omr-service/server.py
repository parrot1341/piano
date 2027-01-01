"""
Optional containerized OMR microservice for Piano Studio (x86_64 fnOS).

Run via:
  docker compose --profile omr up -d --build

Set in `.env`:
  PIANO_OMR_SERVICE_URL=http://omr:8090

Endpoints:
  GET  /health                    -> service, persistent model store & live runtime state
  GET  /logs?tail=80              -> recent streaming log lines & runtime snapshot
  POST /models/sync?download=false -> scan/extract/symlink persistent /models store (optional download)
  POST /recognize                 -> accepts cleaned PNG image(s), returns MusicXML
  POST /render-and-recognize      -> accepts PDF, renders pages, strips colored notes & watermarks, runs Homr
  POST /render-and-recognize-page -> accepts PDF + ?page=N, renders and recognizes a single page
"""
from __future__ import annotations

import asyncio
import importlib.util
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import JSONResponse, Response

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [omr-service] %(message)s",
)
logger = logging.getLogger("piano.omr_service")

_LOG_BUFFER: deque[str] = deque(maxlen=250)
_STATE_LOCK = threading.Lock()
_MODEL_SYNC_LOCK = threading.Lock()
_RUNTIME_STATE: dict[str, Any] = {
    "busy": False,
    "stage": "idle",
    "current_task": "",
    "last_detail": "",
    "started_at": None,
}
_LAST_MODEL_STATUS: dict[str, Any] | None = None

_EMPTY_PAGE_MARKERS = ("No staffs found", "No noteheads or clefs found", "NoStaffDetectedError")
_HOMR_RELEASE_BASE = "https://github.com/liebharc/homr/releases/download/onnx_checkpoints/"
_HOMR_SINGLE_PAGE_TIMEOUT_SEC = 600
_ACTIVE_PROC: subprocess.Popen[str] | None = None
_CANCEL_REQUESTED = False


class OMRCancelledError(RuntimeError):
    """Raised when an active OMR recognition task is manually stopped."""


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
        _set_runtime_state(last_detail="收到手动停止指令，正在终止 Homr 进程...")
    return {"ok": True, "killed_active_process": killed}


def _log(msg: str, level: str = "info") -> None:
    clean = str(msg).rstrip()
    if not clean:
        return
    stamp = datetime.now().strftime("%H:%M:%S")
    with _STATE_LOCK:
        _LOG_BUFFER.append(f"[{stamp}] {clean}")
    log_fn = getattr(logger, level, logger.info)
    log_fn("%s", clean)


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


def _models_dir() -> Path:
    return Path(os.getenv("OMR_MODELS_DIR", "/models"))


def _has_onnxruntime() -> bool:
    return importlib.util.find_spec("onnxruntime") is not None


def _page_sort_key(path: Path) -> tuple[int, str]:
    match = re.search(r"-(\d+)\.png$", path.name, flags=re.IGNORECASE)
    return (int(match.group(1)) if match else 0, path.name)


def _discover_homr_model_targets() -> list[tuple[str, Path, str]]:
    """Discover the 6 CPU ONNX model paths expected by the installed homr version."""
    try:
        from homr import number_recognition, staff_relations  # type: ignore
        from homr.segmentation.config import segnet_path_onnx  # type: ignore
        from homr.transformer.configs import default_config  # type: ignore
    except Exception:
        return []

    raw_items = [
        ("segnet", segnet_path_onnx),
        ("encoder", default_config.filepaths.encoder_path),
        ("decoder", default_config.filepaths.decoder_path),
        ("staff_relations", staff_relations.model_path),
        ("staff_relations_horizontal", staff_relations.horizontal_model_path),
        ("number_recognition", number_recognition.model_path),
    ]
    targets: list[tuple[str, Path, str]] = []
    for key, path_str in raw_items:
        p = Path(path_str)
        stem = p.name.split(".")[0]
        targets.append((key, p, f"{_HOMR_RELEASE_BASE}{stem}.zip"))
    return targets


def _safe_extract_zip(zip_path: Path, dest_dir: Path) -> list[str]:
    extracted: list[str] = []
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest_resolved = dest_dir.resolve()
    with zipfile.ZipFile(zip_path, "r") as zf:
        names = [n for n in zf.namelist() if n and not n.endswith("/")]
        common_prefix = os.path.commonprefix(names) if names else ""
        if common_prefix and not common_prefix.endswith("/"):
            common_prefix = ""
        for original in names:
            rel = os.path.relpath(original, common_prefix) if common_prefix else original
            if os.path.isabs(rel) or ".." in Path(rel).parts:
                _log(f"跳过不安全的压缩包路径: {original}", level="warning")
                continue
            target = (dest_dir / Path(rel).name).resolve()
            if dest_resolved not in target.parents and target != dest_resolved:
                _log(f"跳过越界压缩包路径: {original}", level="warning")
                continue
            tmp_target = target.with_suffix(target.suffix + ".tmp")
            with zf.open(original) as src, open(tmp_target, "wb") as dst:
                shutil.copyfileobj(src, dst)
            os.replace(tmp_target, target)
            extracted.append(target.name)
    return extracted


def _ensure_symlink(target_path: Path, persist_path: Path) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    if target_path.is_symlink():
        try:
            if target_path.resolve() == persist_path.resolve():
                return
        except OSError:
            pass
        target_path.unlink(missing_ok=True)
    elif target_path.exists():
        target_path.unlink(missing_ok=True)
    target_path.symlink_to(persist_path)


def sync_models_from_store(
    models_dir: Path | None = None,
    download_missing: bool = False,
    download_timeout: int = 45,
) -> dict[str, Any]:
    """
    Reconcile Homr ONNX weights between container site-packages and persistent /models store.
    - Extracts any uploaded `<stem>.zip` found inside `models_dir`.
    - Copies existing non-symlink container weights out into `models_dir`.
    - Optionally downloads missing zips from GitHub Releases with timeout & progress logs.
    - Symlinks every available persistent weight into Homr's expected target path.
    """
    global _LAST_MODEL_STATUS
    store = models_dir if models_dir is not None else _models_dir()
    with _MODEL_SYNC_LOCK:
        try:
            store.mkdir(parents=True, exist_ok=True)
        except Exception as exc:
            _log(f"创建持久化模型目录失败 ({store}): {exc}", level="warning")

        targets = _discover_homr_model_targets()
        present_models: list[str] = []
        missing_models: list[dict[str, str]] = []
        errors: list[str] = []

        for key, target_path, download_url in targets:
            persist_path = store / target_path.name
            zip_stem = target_path.name.split(".")[0]
            zip_path = store / f"{zip_stem}.zip"

            if not persist_path.exists() and zip_path.exists():
                try:
                    t0 = time.monotonic()
                    files = _safe_extract_zip(zip_path, store)
                    _log(
                        f"已从持久化目录解压 {zip_path.name} -> {files} ({time.monotonic() - t0:.1f}s)"
                    )
                except Exception as exc:
                    msg = f"解压 {zip_path.name} 失败: {exc}"
                    errors.append(msg)
                    _log(msg, level="error")

            if not persist_path.exists() and target_path.exists() and not target_path.is_symlink():
                try:
                    tmp_copy = persist_path.with_suffix(persist_path.suffix + ".tmp")
                    shutil.copy2(target_path, tmp_copy)
                    os.replace(tmp_copy, persist_path)
                    _log(f"已将容器内现有权重持久化至 {persist_path}")
                except Exception as exc:
                    msg = f"复制现有权重 {target_path.name} 失败: {exc}"
                    errors.append(msg)
                    _log(msg, level="error")

            if not persist_path.exists() and download_missing:
                part_path = zip_path.with_suffix(".zip.part")
                try:
                    _set_runtime_state(
                        busy=True,
                        stage="downloading_model",
                        current_task=key,
                        last_detail=f"正在下载 {zip_path.name}...",
                        reset_timer=True,
                    )
                    t0 = time.monotonic()
                    _log(f"开始下载模型权重: {download_url} (timeout={download_timeout}s)")
                    req = urllib.request.Request(download_url, method="GET")
                    with urllib.request.urlopen(req, timeout=download_timeout) as resp:
                        with open(part_path, "wb") as out:
                            shutil.copyfileobj(resp, out)
                    os.replace(part_path, zip_path)
                    size_mb = zip_path.stat().st_size / (1024 * 1024)
                    files = _safe_extract_zip(zip_path, store)
                    _log(
                        f"模型下载并解压成功: {zip_path.name} ({size_mb:.1f} MB -> {files}, {time.monotonic() - t0:.1f}s)"
                    )
                except Exception as exc:
                    part_path.unlink(missing_ok=True)
                    msg = f"下载 {zip_path.name} 失败: {exc}"
                    errors.append(msg)
                    _log(msg, level="error")
                finally:
                    _set_runtime_state(busy=False, stage="idle", current_task="")

            if persist_path.exists():
                try:
                    _ensure_symlink(target_path, persist_path)
                    companion_persist = store / f"{target_path.name}.data"
                    if companion_persist.exists():
                        _ensure_symlink(Path(f"{target_path}.data"), companion_persist)
                    present_models.append(target_path.name)
                except Exception as exc:
                    msg = f"链接权重 {target_path.name} 失败: {exc}"
                    errors.append(msg)
                    _log(msg, level="error")
                    missing_models.append(
                        {"key": key, "filename": target_path.name, "zip_name": zip_path.name, "url": download_url}
                    )
            else:
                missing_models.append(
                    {"key": key, "filename": target_path.name, "zip_name": zip_path.name, "url": download_url}
                )

        total = len(targets)
        present_count = len(present_models)
        ready = total > 0 and present_count == total
        status: dict[str, Any] = {
            "models_dir": str(store),
            "models_total": total,
            "models_present": present_count,
            "models_ready": ready,
            "present_models": present_models,
            "missing_models": missing_models,
            "errors": errors,
        }
        _LAST_MODEL_STATUS = status
        return status


def _get_model_status_fast() -> dict[str, Any]:
    store = _models_dir()
    targets = _discover_homr_model_targets()
    if not targets:
        return {
            "models_dir": str(store),
            "models_total": 0,
            "models_present": 0,
            "models_ready": False,
            "present_models": [],
            "missing_models": [],
            "errors": [],
        }
    present: list[str] = []
    missing: list[dict[str, str]] = []
    for key, target_path, download_url in targets:
        persist_path = store / target_path.name
        zip_stem = target_path.name.split(".")[0]
        if persist_path.exists() or target_path.exists():
            present.append(target_path.name)
        else:
            missing.append(
                {
                    "key": key,
                    "filename": target_path.name,
                    "zip_name": f"{zip_stem}.zip",
                    "url": download_url,
                }
            )
    return {
        "models_dir": str(store),
        "models_total": len(targets),
        "models_present": len(present),
        "models_ready": len(present) == len(targets),
        "present_models": present,
        "missing_models": missing,
        "errors": list(_LAST_MODEL_STATUS.get("errors", [])) if _LAST_MODEL_STATUS else [],
    }


def _ensure_models_ready_or_raise() -> None:
    status = sync_models_from_store(download_missing=False)
    if status["models_total"] == 0 or status["models_ready"]:
        return

    _log(
        f"检测到缺失 {len(status['missing_models'])} 个模型权重，尝试快速自动拉取（timeout=30s）...",
        level="warning",
    )
    status = sync_models_from_store(download_missing=True, download_timeout=30)
    if status["models_ready"]:
        return

    missing_names = ", ".join(m["zip_name"] for m in status["missing_models"])
    err_summary = "; ".join(status["errors"][:2]) if status["errors"] else "未联网下载"
    detail = (
        f"缺少 {len(status['missing_models'])}/{status['models_total']} 个 Homr 模型权重 "
        f"({missing_names})。请将压缩包放入宿主机 "
        f"/vol1/1000/Docker/piano/data/homr_models/ 后点击「扫描权重目录」"
        f"（自动拉取错误: {err_summary}）"
    )
    _log(detail, level="error")
    raise HTTPException(status_code=503, detail=detail)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    _log("OMR 服务启动，正在校验持久化模型目录...")
    try:
        st = await asyncio.to_thread(sync_models_from_store, None, False)
        if st["models_total"] == 0:
            _log("未导入 homr 包或未能解析权重清单", level="warning")
        elif st["models_ready"]:
            _log(f"模型权重已就绪: {st['models_present']}/{st['models_total']} ({st['models_dir']})")
        else:
            missing = ", ".join(m["zip_name"] for m in st["missing_models"])
            _log(
                f"模型权重缺失 {len(st['missing_models'])}/{st['models_total']}: {missing}。"
                f"可将压缩包放入宿主机 /vol1/1000/Docker/piano/data/homr_models/ 后点击「扫描权重目录」",
                level="warning",
            )
    except Exception as exc:
        _log(f"启动检查模型目录异常: {exc}", level="warning")
    yield


app = FastAPI(title="Piano Studio OMR Service", version="0.2.0", lifespan=lifespan)


_HOMR_SUMMARY_RE = re.compile(
    r"Segnet Inference|Filtered |Found |No staffs|No noteheads|Skipping empty",
    flags=re.IGNORECASE,
)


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
                    # Stop cleanly inside the whitespace gap before hitting previous Jianpu/text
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


def _summarize_homr_output(lines: list[str]) -> str:
    """Extract up to 4 concise Homr diagnostic lines for backend/UI reporting."""
    matched: list[str] = []
    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        if _HOMR_SUMMARY_RE.search(line):
            matched.append(line)
    if matched:
        return " | ".join(matched[-4:])[:240]
    for raw in reversed(lines):
        line = raw.strip()
        if line:
            return line[:240]
    return "无额外输出"


def _clean_score_image(
    src_png: Path,
    dst_png: Path,
    max_chroma: int = 42,
    max_lum: int = 235,
    isolate_staves: bool = True,
) -> dict[str, Any]:
    """
    Soft-grayscale score cleaner for dual-notation teaching PDFs.
    - Preserves anti-aliased thin staff lines (no hard 0/255 binarization).
    - Strips colored teaching annotations unless a scan is predominantly tinted (chroma safety guard).
    - Strips outer dark screenshot borders and masks out Jianpu/text outside 5-line staff bands.
    """
    from PIL import Image

    t0 = time.monotonic()
    with Image.open(src_png) as img:
        rgb = img.convert("RGB")
        w, h = rgb.size
        total = max(1, w * h)
        try:
            import numpy as np  # type: ignore

            arr = np.asarray(rgb, dtype=np.int16)
            hi = arr.max(axis=2)
            lo = arr.min(axis=2)
            chroma = hi - lo
            lum = (arr[:, :, 0] * 77 + arr[:, :, 1] * 150 + arr[:, :, 2] * 29) >> 8

            raw_dark_mask = lum <= 215
            raw_dark_count = int(raw_dark_mask.sum())
            neutral_dark_count = int((raw_dark_mask & (chroma <= max_chroma)).sum())
            chroma_bypassed = raw_dark_count > 0 and neutral_dark_count < (raw_dark_count * 0.25)

            if chroma_bypassed:
                color_stripped_count = 0
                gray = np.where(lum <= max_lum, lum, 255).astype(np.uint8)
            else:
                color_mask = (chroma > max_chroma) & (lum <= max_lum)
                color_stripped_count = int(color_mask.sum())
                keep_mask = (chroma <= max_chroma) & (lum <= max_lum)
                gray = np.where(keep_mask, lum, 255).astype(np.uint8)

            # Strip solid dark screenshot letterbox borders along left/right edges
            max_cols = max(1, int(w * 0.08))
            min_col_dark = int(h * 0.85)
            col_dark = (gray <= 185).sum(axis=0)
            left_end = 0
            while left_end < max_cols and int(col_dark[left_end]) >= min_col_dark:
                left_end += 1
            right_start = w
            while (
                w - right_start < max_cols
                and right_start > left_end
                and int(col_dark[right_start - 1]) >= min_col_dark
            ):
                right_start -= 1
            if left_end > 0:
                gray[:, :left_end] = 255
            if right_start < w:
                gray[:, right_start:] = 255

            row_dark_counts = (gray <= 215).sum(axis=1).tolist()
            bands = _detect_five_line_staff_bands(row_dark_counts, w, h)
            isolated = False
            if isolate_staves and bands:
                keep_rows = np.zeros(h, dtype=bool)
                for y0, y1 in bands:
                    keep_rows[max(0, y0) : min(h, y1)] = True
                gray[~keep_rows, :] = 255
                isolated = True

            clean_dark_count = int((gray <= 215).sum())
            Image.fromarray(gray, mode="L").save(dst_png, format="PNG")
            raw_dark_ratio = raw_dark_count / total
            clean_dark_ratio = clean_dark_count / total
            color_stripped_ratio = color_stripped_count / total
            _log(
                f"[clean] {src_png.name} {w}x{h} numpy soft-gray "
                f"bands={len(bands)} raw_dark={raw_dark_ratio:.4f} clean_dark={clean_dark_ratio:.4f} "
                f"color_stripped={color_stripped_ratio:.4f} chroma_bypassed={chroma_bypassed} "
                f"({time.monotonic() - t0:.2f}s)"
            )
            return {
                "width": w,
                "height": h,
                "mode": "soft-gray",
                "raw_dark_ratio": round(raw_dark_ratio, 4),
                "clean_dark_ratio": round(clean_dark_ratio, 4),
                "color_stripped_ratio": round(color_stripped_ratio, 4),
                "staff_bands": [[y0, y1] for y0, y1 in bands],
                "isolated_staves": isolated,
                "chroma_bypassed": chroma_bypassed,
            }
        except ImportError:
            pass

        raw = rgb.tobytes()

    # Pure-Python fallback (used when numpy is unavailable, e.g. lightweight unit tests)
    raw_dark_count = 0
    neutral_dark_count = 0
    for i in range(total):
        b0 = i * 3
        r, g, b = raw[b0], raw[b0 + 1], raw[b0 + 2]
        hi = max(r, g, b)
        lo = min(r, g, b)
        lum = (r * 77 + g * 150 + b * 29) >> 8
        if lum <= 215:
            raw_dark_count += 1
            if (hi - lo) <= max_chroma:
                neutral_dark_count += 1

    chroma_bypassed = raw_dark_count > 0 and neutral_dark_count < (raw_dark_count * 0.25)
    color_stripped_count = 0
    gray_bytes = bytearray([255]) * total
    for i in range(total):
        b0 = i * 3
        r, g, b = raw[b0], raw[b0 + 1], raw[b0 + 2]
        hi = max(r, g, b)
        lo = min(r, g, b)
        lum = (r * 77 + g * 150 + b * 29) >> 8
        if chroma_bypassed:
            if lum <= max_lum:
                gray_bytes[i] = lum
        elif (hi - lo) > max_chroma and lum <= max_lum:
            color_stripped_count += 1
        elif lum <= max_lum:
            gray_bytes[i] = lum

    # Strip outer dark letterbox borders along left/right edges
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

    row_dark_counts = []
    for y in range(h):
        start = y * w
        end = start + w
        row_dark_counts.append(sum(1 for v in gray_bytes[start:end] if v <= 215))

    bands = _detect_five_line_staff_bands(row_dark_counts, w, h)
    isolated = False
    if isolate_staves and bands:
        keep_rows = bytearray([0]) * h
        for y0, y1 in bands:
            for y in range(max(0, y0), min(h, y1)):
                keep_rows[y] = 1
        white_row = bytes([255]) * w
        for y in range(h):
            if not keep_rows[y]:
                start = y * w
                gray_bytes[start : start + w] = white_row
        isolated = True

    clean_dark_count = sum(1 for v in gray_bytes if v <= 215)
    out = Image.frombytes("L", (w, h), bytes(gray_bytes))
    out.save(dst_png, format="PNG")
    raw_dark_ratio = raw_dark_count / total
    clean_dark_ratio = clean_dark_count / total
    color_stripped_ratio = color_stripped_count / total
    _log(
        f"[clean] {src_png.name} {w}x{h} python soft-gray "
        f"bands={len(bands)} raw_dark={raw_dark_ratio:.4f} clean_dark={clean_dark_ratio:.4f} "
        f"color_stripped={color_stripped_ratio:.4f} chroma_bypassed={chroma_bypassed} "
        f"({time.monotonic() - t0:.2f}s)"
    )
    return {
        "width": w,
        "height": h,
        "mode": "soft-gray",
        "raw_dark_ratio": round(raw_dark_ratio, 4),
        "clean_dark_ratio": round(clean_dark_ratio, 4),
        "color_stripped_ratio": round(color_stripped_ratio, 4),
        "staff_bands": [[y0, y1] for y0, y1 in bands],
        "isolated_staves": isolated,
        "chroma_bypassed": chroma_bypassed,
    }


def _merge_musicxml_pages(xml_paths: list[Path]) -> str:
    """Concatenate single-page MusicXML <measure> elements under part P1 cleanly."""
    if not xml_paths:
        raise RuntimeError("No MusicXML files produced")
    if len(xml_paths) == 1:
        return xml_paths[0].read_text(encoding="utf-8", errors="replace")

    base_tree = ET.parse(xml_paths[0])
    base_root = base_tree.getroot()
    base_part = base_root.find(".//part")
    if base_part is None:
        return xml_paths[0].read_text(encoding="utf-8", errors="replace")

    measure_num = len(base_part.findall("measure"))
    for p in xml_paths[1:]:
        try:
            tree = ET.parse(p)
            part = tree.getroot().find(".//part")
            if part is None:
                continue
            for idx, m in enumerate(part.findall("measure")):
                measure_num += 1
                m.set("number", str(measure_num))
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


def _prepare_color_stripped_fallback(
    src_png: Path,
    dst_png: Path,
    max_chroma: int = 42,
    max_lum: int = 235,
) -> None:
    """Create a grayscale fallback image with colored annotations stripped (no vertical band cropping)."""
    try:
        from PIL import Image

        with Image.open(src_png) as img:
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

        dst_png.parent.mkdir(parents=True, exist_ok=True)
        Image.frombytes("L", (w, h), bytes(gray)).save(dst_png, format="PNG")
    except Exception:
        dst_png.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_png, dst_png)


def _should_retry_with_raw(clean_stats: dict[str, Any]) -> bool:
    return (
        len(clean_stats.get("staff_bands") or []) > 0
        or float(clean_stats.get("raw_dark_ratio") or 0.0) >= 0.015
    )


def _run_homr_single_image(img: Path, work_dir: Path, homr_bin: str) -> tuple[Path | None, str]:
    global _ACTIVE_PROC
    if _is_cancel_requested():
        raise OMRCancelledError("OMR 任务已被手动停止")

    expected_xml = img.with_suffix(".musicxml")
    expected_xml.unlink(missing_ok=True)
    cmd = [homr_bin, "--no-title", str(img)]
    _log(f"[homr] 启动推理: {' '.join(cmd)}")
    _set_runtime_state(
        stage="homr_inference",
        current_task=img.name,
        last_detail=f"启动 Homr 推理 {img.name}",
    )

    t0 = time.monotonic()
    lines: list[str] = []
    proc = subprocess.Popen(
        cmd,
        cwd=str(work_dir),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    with _STATE_LOCK:
        _ACTIVE_PROC = proc

    def _drain_stdout() -> None:
        if proc.stdout is None:
            return
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            lines.append(line)
            if len(lines) > 200:
                del lines[:-150]
            _log(f"[homr:{img.name}] {line}")
            _set_runtime_state(last_detail=line[:160])

    reader = threading.Thread(target=_drain_stdout, daemon=True)
    reader.start()

    try:
        try:
            rc = proc.wait(timeout=_HOMR_SINGLE_PAGE_TIMEOUT_SEC)
        except subprocess.TimeoutExpired as exc:
            proc.kill()
            reader.join(timeout=2)
            elapsed = time.monotonic() - t0
            tail = "\n".join(lines)[-400:]
            _log(
                f"[homr] {img.name} 推理超时 ({elapsed:.1f}s > {_HOMR_SINGLE_PAGE_TIMEOUT_SEC}s)",
                level="error",
            )
            raise RuntimeError(
                f"Homr 单页推理超时（{img.name}, >{_HOMR_SINGLE_PAGE_TIMEOUT_SEC}s），最后输出: {tail}"
            ) from exc
    finally:
        with _STATE_LOCK:
            if _ACTIVE_PROC is proc:
                _ACTIVE_PROC = None

    reader.join(timeout=2)
    elapsed = time.monotonic() - t0
    if _is_cancel_requested():
        _log(f"[homr] {img.name} 已被手动停止 (耗时 {elapsed:.1f}s)", level="warning")
        raise OMRCancelledError("OMR 任务已被手动停止")

    summary = _summarize_homr_output(lines)
    _log(f"[homr] {img.name} 结束: exit={rc}, 耗时 {elapsed:.1f}s")

    if expected_xml.exists() and expected_xml.stat().st_size > 0:
        return expected_xml, summary

    combined = "\n".join(lines)
    if rc == 2 and any(marker in combined for marker in _EMPTY_PAGE_MARKERS):
        _log(f"[homr] {img.name} 未检测到五线谱，按空页/封面跳过 ({summary})")
        return None, summary

    err_tail = combined.strip()[-400:]
    raise RuntimeError(f"Homr 识别失败（{img.name}, exit={rc}）: {err_tail}")


def _run_homr_on_images(
    images: list[Path],
    work_dir: Path,
    raw_fallbacks: list[Path] | None = None,
    clean_stats_list: list[dict[str, Any]] | None = None,
) -> str:
    homr_bin = shutil.which("homr")
    if not homr_bin:
        raise HTTPException(status_code=503, detail="homr CLI 未安装")
    if not _has_onnxruntime():
        raise HTTPException(status_code=503, detail="onnxruntime 未安装，请安装 homr[cpu]")
    _ensure_models_ready_or_raise()

    xml_outputs: list[Path] = []
    skip_summaries: list[str] = []
    for idx, img in enumerate(images):
        if _is_cancel_requested():
            raise OMRCancelledError("OMR 任务已被手动停止")
        xml_path, summary_1 = _run_homr_single_image(img, work_dir, homr_bin)
        if xml_path is None and raw_fallbacks and idx < len(raw_fallbacks):
            raw_stats = clean_stats_list[idx] if (clean_stats_list and idx < len(clean_stats_list)) else None
            clean_stats = (
                raw_stats
                if isinstance(raw_stats, dict)
                else {"staff_bands": [], "raw_dark_ratio": 0.0, "isolated_staves": False}
            )
            if _should_retry_with_raw(clean_stats):
                fallback_img = work_dir / f"raw-{img.name}"
                _prepare_color_stripped_fallback(raw_fallbacks[idx], fallback_img)
                _log(
                    f"[homr] {img.name} 预处理图未检出五线谱 ({summary_1})，检测到有效谱表/墨迹，自动回退原图重试...",
                    level="warning",
                )
                _set_runtime_state(
                    stage="homr_fallback",
                    current_task=f"{img.name} (原图重试)",
                    last_detail=f"预处理未检出，回退原图重试 {img.name}...",
                )
                xml_path, summary_2 = _run_homr_single_image(fallback_img, work_dir, homr_bin)
                if xml_path is None:
                    skip_summaries.append(f"{img.name}: 预处理图: {summary_1}; 原图回退: {summary_2}")
            else:
                skip_summaries.append(f"{img.name}: {summary_1}")
        elif xml_path is None:
            skip_summaries.append(f"{img.name}: {summary_1}")
        if xml_path is not None:
            xml_outputs.append(xml_path)

    if not xml_outputs:
        detail_suffix = f"（{'; '.join(skip_summaries[:2])[:320]}）" if skip_summaries else ""
        raise RuntimeError(f"所有页面均未检测到有效五线谱，无法生成 MusicXML{detail_suffix}")

    return _merge_musicxml_pages(xml_outputs)


def _recognize_bytes_sync(payloads: list[tuple[str, bytes]]) -> tuple[int, str]:
    _reset_cancel_flag()
    _set_runtime_state(
        busy=True,
        stage="recognize_images",
        current_task=f"{len(payloads)} 张图片",
        last_detail="准备写入临时图片...",
        reset_timer=True,
    )
    t0 = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix="piano_omr_") as tmp:
            work = Path(tmp)
            saved: list[Path] = []
            for name, data in payloads:
                p = work / name
                p.write_bytes(data)
                saved.append(p)
            musicxml = _run_homr_on_images(saved, work)
            _log(f"[task] /recognize 完成: {len(saved)} 张, 总耗时 {time.monotonic() - t0:.1f}s")
            return len(saved), musicxml
    finally:
        _set_runtime_state(busy=False, stage="idle", current_task="")


def _render_and_recognize_pdf_sync(pdf_bytes: bytes) -> tuple[int, str]:
    if not shutil.which("pdftoppm"):
        raise HTTPException(status_code=503, detail="pdftoppm 未安装")

    _reset_cancel_flag()
    _set_runtime_state(
        busy=True,
        stage="pdftoppm",
        current_task="整份 PDF",
        last_detail=f"PDF 大小 {len(pdf_bytes) / 1024:.1f} KB",
        reset_timer=True,
    )
    t0 = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix="piano_omr_pdf_") as tmp:
            work = Path(tmp)
            pdf_path = work / "input.pdf"
            pdf_path.write_bytes(pdf_bytes)

            raw_dir = work / "raw"
            clean_dir = work / "clean"
            raw_dir.mkdir(parents=True, exist_ok=True)
            clean_dir.mkdir(parents=True, exist_ok=True)

            t_pdf = time.monotonic()
            proc = subprocess.run(
                ["pdftoppm", "-png", "-r", "300", "-f", "1", "-l", "20", str(pdf_path), str(raw_dir / "page")],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if proc.returncode != 0:
                raise HTTPException(
                    status_code=400, detail=f"pdftoppm 失败: {(proc.stderr or proc.stdout)[:300]}"
                )

            raw_pngs = sorted(raw_dir.glob("page-*.png"), key=_page_sort_key)
            _log(f"[pdftoppm] 整份 PDF 渲染 {len(raw_pngs)} 页 ({time.monotonic() - t_pdf:.2f}s)")
            if not raw_pngs:
                raise HTTPException(status_code=400, detail="PDF 未渲染出有效页面")

            _set_runtime_state(stage="preprocess", last_detail=f"正在柔化灰度预处理 {len(raw_pngs)} 页...")
            cleaned: list[Path] = []
            clean_stats_list: list[dict[str, Any]] = []
            for raw_png in raw_pngs:
                if _is_cancel_requested():
                    raise OMRCancelledError("OMR 任务已被手动停止")
                dst = clean_dir / raw_png.name
                raw_stats = _clean_score_image(raw_png, dst)
                cleaned.append(dst)
                clean_stats_list.append(
                    raw_stats
                    if isinstance(raw_stats, dict)
                    else {"staff_bands": [], "raw_dark_ratio": 0.0, "isolated_staves": False}
                )

            musicxml = _run_homr_on_images(
                cleaned,
                work,
                raw_fallbacks=raw_pngs,
                clean_stats_list=clean_stats_list,
            )
            _log(f"[task] /render-and-recognize 完成: {len(cleaned)} 页, 总耗时 {time.monotonic() - t0:.1f}s")
            return len(cleaned), musicxml
    finally:
        _set_runtime_state(busy=False, stage="idle", current_task="")


def _render_and_recognize_pdf_page_sync(pdf_bytes: bytes, page: int) -> dict[str, object]:
    if not shutil.which("pdftoppm"):
        raise HTTPException(status_code=503, detail="pdftoppm 未安装")
    homr_bin = shutil.which("homr")
    if not homr_bin:
        raise HTTPException(status_code=503, detail="homr CLI 未安装")
    if not _has_onnxruntime():
        raise HTTPException(status_code=503, detail="onnxruntime 未安装，请安装 homr[cpu]")

    _reset_cancel_flag()
    _set_runtime_state(
        busy=True,
        stage="model_check",
        current_task=f"第 {page} 页",
        last_detail=f"收到 PDF ({len(pdf_bytes) / 1024:.1f} KB)，正在检查模型权重...",
        reset_timer=True,
    )
    t0 = time.monotonic()
    try:
        _ensure_models_ready_or_raise()

        with tempfile.TemporaryDirectory(prefix="piano_omr_p_") as tmp:
            work = Path(tmp)
            pdf_path = work / "input.pdf"
            pdf_path.write_bytes(pdf_bytes)

            raw_dir = work / "raw"
            clean_dir = work / "clean"
            raw_dir.mkdir(parents=True, exist_ok=True)
            clean_dir.mkdir(parents=True, exist_ok=True)

            _set_runtime_state(stage="pdftoppm", last_detail=f"正在渲染第 {page} 页 (300 DPI)...")
            t_pdf = time.monotonic()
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

            raw_pngs = sorted(raw_dir.glob("page-*.png"), key=_page_sort_key)
            _log(f"[pdftoppm] 第 {page} 页渲染出 {len(raw_pngs)} 张图片 ({time.monotonic() - t_pdf:.2f}s)")
            if not raw_pngs:
                return {"engine": "homr-v1", "page": page, "empty": True, "musicxml": "", "detail": "PDF 未渲染出页面"}

            _set_runtime_state(stage="preprocess", last_detail=f"正在柔化灰度预处理第 {page} 页...")
            dst = clean_dir / f"page-{page}.png"
            raw_stats = _clean_score_image(raw_pngs[0], dst)
            clean_stats = (
                raw_stats
                if isinstance(raw_stats, dict)
                else {"staff_bands": [], "raw_dark_ratio": 0.0, "isolated_staves": False}
            )
            xml_path, summary_1 = _run_homr_single_image(dst, work, homr_bin)
            used_fallback = False

            if xml_path is None and _should_retry_with_raw(clean_stats):
                fallback_img = work / f"raw-page-{page}.png"
                _prepare_color_stripped_fallback(raw_pngs[0], fallback_img)
                _log(
                    f"[homr] 第 {page} 页预处理图未检出五线谱 ({summary_1})，检测到有效谱表/墨迹，自动回退原图重试...",
                    level="warning",
                )
                _set_runtime_state(
                    stage="homr_fallback",
                    current_task=f"第 {page} 页 (原图重试)",
                    last_detail=f"预处理未检出，回退原图重试第 {page} 页...",
                )
                xml_path, summary_2 = _run_homr_single_image(fallback_img, work, homr_bin)
                total_dt = time.monotonic() - t0
                if xml_path is None:
                    detail = f"预处理图: {summary_1}; 原图回退: {summary_2}"
                    _log(f"[task] 第 {page} 页回退原图后仍未检出五线谱 (总耗时 {total_dt:.1f}s): {detail}")
                    return {
                        "engine": "homr-v1",
                        "page": page,
                        "empty": True,
                        "musicxml": "",
                        "detail": detail,
                    }
                used_fallback = True

            total_dt = time.monotonic() - t0
            if xml_path is None:
                _log(f"[task] 第 {page} 页为空页/跳过 (总耗时 {total_dt:.1f}s): {summary_1}")
                return {
                    "engine": "homr-v1",
                    "page": page,
                    "empty": True,
                    "musicxml": "",
                    "detail": summary_1,
                }

            xml_text = xml_path.read_text(encoding="utf-8", errors="replace")

            # Quality guard: if preprocessed pass collapsed to single-staff or empty measures, compare with raw render
            if not used_fallback and not _is_cancel_requested():
                q1 = _assess_musicxml_quality(xml_text)
                if q1["degraded"]:
                    _log(
                        f"[quality] 第 {page} 页检测到谱表/音符退化 "
                        f"(measures={q1['measures']}, notes={q1['notes']}, empty={q1['empty_measures']}, "
                        f"2staff={q1['systems_with_two_staves']}, 1staff={q1['systems_with_one_staff']})，对比原图重试...",
                        level="warning",
                    )
                    fallback_img = work / f"raw-page-{page}.png"
                    _prepare_color_stripped_fallback(raw_pngs[0], fallback_img)
                    _set_runtime_state(
                        stage="homr_quality_fallback",
                        current_task=f"第 {page} 页 (原图对比)",
                        last_detail=f"检测到谱表退化，对比原图重试第 {page} 页...",
                    )
                    raw_xml_path, _summary_raw = _run_homr_single_image(fallback_img, work, homr_bin)
                    if raw_xml_path is not None:
                        raw_xml_text = raw_xml_path.read_text(encoding="utf-8", errors="replace")
                        q2 = _assess_musicxml_quality(raw_xml_text)
                        score1 = (q1["systems_with_two_staves"], q1["notes"], -q1["empty_measures"])
                        score2 = (q2["systems_with_two_staves"], q2["notes"], -q2["empty_measures"])
                        if score2 > score1:
                            xml_text = raw_xml_text
                            used_fallback = True
                            _log(
                                f"[task] 第 {page} 页原图对比更完整，已采用原图结果 "
                                f"({score1} -> {score2})"
                            )
                        else:
                            _log(
                                f"[task] 第 {page} 页原图对比未优于预处理图，保留预处理结果 "
                                f"({score1} >= {score2})"
                            )

            total_dt = time.monotonic() - t0
            tag = " [原图回退]" if used_fallback else ""
            _log(f"[task] 第 {page} 页识别完成{tag} ({len(xml_text)} 字符, 总耗时 {total_dt:.1f}s)")
            result: dict[str, object] = {
                "engine": "homr-v1",
                "page": page,
                "empty": False,
                "musicxml": xml_text,
            }
            if used_fallback:
                result["used_fallback"] = True
            return result
    finally:
        _set_runtime_state(busy=False, stage="idle", current_task="")


@app.get("/health")
def health():
    has_homr = shutil.which("homr") is not None
    has_ort = _has_onnxruntime()
    model_status = _get_model_status_fast()
    runtime = _get_runtime_snapshot()
    is_ok = has_homr and has_ort and (model_status["models_total"] == 0 or model_status["models_ready"])
    return {
        "status": "ok" if is_ok else "degraded",
        "engine": "homr-v1",
        "homr_installed": has_homr,
        "onnxruntime_installed": has_ort,
        "pdftoppm_installed": shutil.which("pdftoppm") is not None,
        "models_dir": model_status["models_dir"],
        "models_ready": model_status["models_ready"],
        "models_present": model_status["models_present"],
        "models_total": model_status["models_total"],
        "missing_models": model_status["missing_models"],
        **runtime,
    }


@app.get("/logs")
def get_logs(tail: int = Query(default=80, ge=1, le=250)):
    runtime = _get_runtime_snapshot()
    model_status = _get_model_status_fast()
    return {
        **runtime,
        **model_status,
        "logs": _get_logs(tail),
    }


@app.post("/models/sync")
async def sync_models(download: bool = Query(default=False)):
    _log(f"收到模型同步请求 (download={download})")
    result = await asyncio.to_thread(sync_models_from_store, None, download)
    return JSONResponse(result)


@app.post("/cancel")
def cancel():
    return JSONResponse(cancel_active_task())


@app.post("/recognize")
async def recognize(files: list[UploadFile] = File(...)):
    if not files:
        raise HTTPException(status_code=400, detail="请至少上传一张乐谱图片")

    payloads: list[tuple[str, bytes]] = []
    for idx, up in enumerate(files, start=1):
        payloads.append((f"page-{idx:03d}.png", await up.read()))

    try:
        page_count, musicxml = await asyncio.to_thread(_recognize_bytes_sync, payloads)
    except OMRCancelledError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        _log(f"/recognize 异常: {exc}", level="error")
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    return JSONResponse({"engine": "homr-v1", "pages": page_count, "musicxml": musicxml})


@app.post("/render-and-recognize")
async def render_and_recognize(pdf_file: UploadFile = File(...)):
    pdf_bytes = await pdf_file.read()
    try:
        page_count, musicxml = await asyncio.to_thread(_render_and_recognize_pdf_sync, pdf_bytes)
    except OMRCancelledError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        _log(f"/render-and-recognize 异常: {exc}", level="error")
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    return JSONResponse({"engine": "homr-v1", "pages": page_count, "musicxml": musicxml})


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
    with tempfile.TemporaryDirectory(prefix="omr_render_") as tmp:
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
        raw_pngs = sorted(raw_dir.glob("page-*.png"), key=_page_sort_key)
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

