"""
Pure-stdlib HTTP adapter for an optional containerized OMR service
(Homr / oemer / Audiveris running under `docker compose --profile omr`).
"""
from __future__ import annotations

import json
import logging
import queue
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
import xml.etree.ElementTree as ET
from collections import deque
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

_omr_logger = logging.getLogger("piano.omr")
if not _omr_logger.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] [piano-omr] %(message)s"))
    _omr_logger.addHandler(_handler)
_omr_logger.setLevel(logging.INFO)
_omr_logger.propagate = False

_BACKEND_LOG_LOCK = threading.Lock()
_BACKEND_OMR_LOGS: deque[str] = deque(maxlen=250)


def record_omr_log(msg: str, level: str = "info") -> None:
    clean = str(msg).rstrip()
    if not clean:
        return
    stamp = datetime.now().strftime("%H:%M:%S")
    with _BACKEND_LOG_LOCK:
        _BACKEND_OMR_LOGS.append(f"[{stamp}] {clean}")
    log_fn = getattr(_omr_logger, level, _omr_logger.info)
    log_fn("%s", clean)


def get_backend_omr_logs(tail: int = 80) -> list[str]:
    limit = max(1, min(250, int(tail)))
    with _BACKEND_LOG_LOCK:
        return list(_BACKEND_OMR_LOGS)[-limit:]


class OMREngineError(RuntimeError):
    """Raised when rendering or calling the external OMR service fails."""


class OMRNotFoundError(OMREngineError):
    """Raised when an OMR endpoint returns HTTP 404 (e.g. older container version)."""


_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _open_omr_request(req: urllib.request.Request, timeout_sec: float):
    """Send internal OMR HTTP requests directly, bypassing HTTP_PROXY/HTTPS_PROXY."""
    return _NO_PROXY_OPENER.open(req, timeout=timeout_sec)


@dataclass
class OMRResult:
    musicxml_bytes: bytes
    engine: str
    pages_processed: int
    preprocess_stats: list[dict[str, Any]]


def _encode_multipart(files: list[tuple[str, str, bytes, str]]) -> tuple[bytes, str]:
    boundary = f"----PianoOMR{uuid.uuid4().hex}"
    body = bytearray()
    for field_name, filename, content, content_type in files:
        body.extend(f"--{boundary}\r\n".encode("utf-8"))
        body.extend(
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode("utf-8")
        )
        body.extend(f"Content-Type: {content_type}\r\n\r\n".encode("utf-8"))
        body.extend(content)
        body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode("utf-8"))
    return bytes(body), f"multipart/form-data; boundary={boundary}"


def has_pdftoppm() -> bool:
    return shutil.which("pdftoppm") is not None


def render_pdf_to_pngs(
    pdf_path: Path,
    out_dir: Path,
    dpi: int = 220,
    max_pages: int = 12,
) -> list[Path]:
    """Render PDF pages to PNGs using pdftoppm (poppler-utils)."""
    if not has_pdftoppm():
        raise OMREngineError("pdftoppm 未安装，无法在本地渲染 PDF 页面")
    out_dir.mkdir(parents=True, exist_ok=True)
    prefix = out_dir / "page"
    cmd = [
        "pdftoppm",
        "-png",
        "-r",
        str(int(dpi)),
        "-f",
        "1",
        "-l",
        str(max(1, int(max_pages))),
        str(pdf_path),
        str(prefix),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise OMREngineError(f"pdftoppm 渲染失败: {(proc.stderr or proc.stdout).strip()[:300]}")
    return sorted(out_dir.glob("page-*.png"))


def render_pdf_single_page_to_png(
    pdf_path: Path,
    out_dir: Path,
    page_num: int,
    dpi: int = 180,
) -> Path:
    """Render a single PDF page to PNG using local pdftoppm."""
    if not has_pdftoppm():
        raise OMREngineError("pdftoppm 未安装，无法在本地渲染 PDF 页面")
    out_dir.mkdir(parents=True, exist_ok=True)
    target_page = max(1, int(page_num))
    prefix = out_dir / f"single-p{target_page}"
    cmd = [
        "pdftoppm",
        "-png",
        "-r",
        str(int(dpi)),
        "-f",
        str(target_page),
        "-l",
        str(target_page),
        str(pdf_path),
        str(prefix),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise OMREngineError(f"pdftoppm 渲染失败: {(proc.stderr or proc.stdout).strip()[:300]}")
    matches = sorted(out_dir.glob(f"single-p{target_page}-*.png"))
    if not matches:
        raise OMREngineError(f"PDF 第 {target_page} 页未渲染出图像")
    return matches[-1]


def call_omr_render_pdf_page(
    service_url: str,
    pdf_path: Path,
    page_num: int,
    dpi: int = 180,
    timeout_sec: int = 60,
) -> bytes:
    """POST raw PDF to {service_url}/render-page?page=N&dpi=D and return raw PNG bytes."""
    base = (service_url or "").strip().rstrip("/")
    if not base:
        raise OMREngineError("未配置 OMR 服务地址")
    payload, content_type = _encode_multipart(
        [("pdf_file", pdf_path.name, pdf_path.read_bytes(), "application/pdf")]
    )
    url = f"{base}/render-page?page={max(1, int(page_num))}&dpi={max(72, min(300, int(dpi)))}"
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={"Content-Type": content_type},
    )
    try:
        with _open_omr_request(req, timeout_sec=timeout_sec) as resp:
            data = resp.read()
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")[:300]
        if exc.code == 404:
            raise OMRNotFoundError(f"OMR 服务未提供 /render-page 接口: HTTP 404 {err_body}") from exc
        raise OMREngineError(f"渲染第 {page_num} 页失败: HTTP {exc.code} {err_body}") from exc
    except Exception as exc:
        raise OMREngineError(f"调用 /render-page 失败: {exc}") from exc
    if not data:
        raise OMREngineError(f"第 {page_num} 页渲染返回空图像")
    return data


def check_omr_service_health(service_url: str | None, timeout_sec: float = 5.0) -> dict[str, Any]:
    """Check whether the optional OMR microservice is reachable and inspect model/runtime state."""
    base = (service_url or "").strip().rstrip("/")
    if not base:
        return {
            "configured": False,
            "available": False,
            "service_status": "unconfigured",
            "engine": "",
            "detail": "未配置 PIANO_OMR_SERVICE_URL",
        }
    req = urllib.request.Request(f"{base}/health", method="GET")
    try:
        with _open_omr_request(req, timeout_sec=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw) if raw.strip().startswith("{") else {}
            svc_status = str(data.get("status") or "ok")
            return {
                "configured": True,
                "available": resp.status == 200,
                "service_status": svc_status,
                "engine": str(data.get("engine") or "omr-http"),
                "detail": "OMR 服务在线" if svc_status == "ok" else "OMR 服务降级（缺少依赖或模型权重）",
                "onnxruntime_installed": bool(data.get("onnxruntime_installed", False)),
                "models_dir": str(data.get("models_dir") or "/models"),
                "models_ready": bool(data.get("models_ready", False)),
                "models_present": int(data.get("models_present", 0)),
                "models_total": int(data.get("models_total", 0)),
                "missing_models": list(data.get("missing_models") or []),
                "busy": bool(data.get("busy", False)),
                "stage": str(data.get("stage") or "idle"),
                "current_task": str(data.get("current_task") or ""),
                "last_detail": str(data.get("last_detail") or ""),
                "elapsed_sec": float(data.get("elapsed_sec") or 0.0),
            }
    except Exception as exc:
        return {
            "configured": True,
            "available": False,
            "service_status": "offline",
            "engine": "",
            "detail": f"OMR 服务不可达: {exc}",
        }


def fetch_omr_service_logs(
    service_url: str | None,
    tail: int = 80,
    timeout_sec: float = 5.0,
) -> dict[str, Any]:
    """Fetch streaming log lines and live runtime snapshot from the OMR container."""
    base = (service_url or "").strip().rstrip("/")
    if not base:
        raise OMREngineError("未配置 PIANO_OMR_SERVICE_URL")
    req = urllib.request.Request(f"{base}/logs?tail={max(1, min(250, int(tail)))}", method="GET")
    try:
        with _open_omr_request(req, timeout_sec=timeout_sec) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except Exception as exc:
        raise OMREngineError(f"获取 OMR 服务日志失败: {exc}") from exc


def trigger_omr_models_sync(
    service_url: str | None,
    download: bool = False,
    timeout_sec: int = 120,
) -> dict[str, Any]:
    """Ask the OMR container to scan/extract/symlink persistent /models weights (optionally downloading)."""
    base = (service_url or "").strip().rstrip("/")
    if not base:
        raise OMREngineError("未配置 PIANO_OMR_SERVICE_URL")
    flag = "true" if download else "false"
    req = urllib.request.Request(
        f"{base}/models/sync?download={flag}",
        data=b"",
        method="POST",
    )
    record_omr_log(f"请求 OMR 同步模型目录 (download={flag}, timeout={timeout_sec}s)")
    t0 = time.monotonic()
    try:
        with _open_omr_request(req, timeout_sec=timeout_sec) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            record_omr_log(
                f"模型同步返回: {data.get('models_present', 0)}/{data.get('models_total', 0)} "
                f"(ready={data.get('models_ready')}, {time.monotonic() - t0:.1f}s)"
            )
            return data
    except Exception as exc:
        elapsed = time.monotonic() - t0
        record_omr_log(f"模型同步失败 ({elapsed:.1f}s): {exc}", level="error")
        raise OMREngineError(f"同步 OMR 模型权重失败: {exc}") from exc


def call_omr_recognize_images(
    service_url: str,
    image_paths: list[Path],
    timeout_sec: int = 300,
) -> tuple[bytes, str]:
    """POST cleaned PNG images to {service_url}/recognize and return (musicxml_bytes, engine)."""
    base = service_url.strip().rstrip("/")
    if not base:
        raise OMREngineError("未配置 PIANO_OMR_SERVICE_URL")
    if not image_paths:
        raise OMREngineError("没有可供识别的乐谱图片")

    parts = [
        ("files", p.name, p.read_bytes(), "image/png")
        for p in image_paths
    ]
    payload, content_type = _encode_multipart(parts)
    req = urllib.request.Request(
        f"{base}/recognize",
        data=payload,
        method="POST",
        headers={"Content-Type": content_type},
    )
    return _read_omr_response(req, timeout_sec=timeout_sec)


def call_omr_recognize_pdf(
    service_url: str,
    pdf_path: Path,
    timeout_sec: int = 600,
) -> tuple[bytes, str]:
    """Fallback: POST raw PDF to {service_url}/render-and-recognize when backend lacks pdftoppm."""
    base = service_url.strip().rstrip("/")
    if not base:
        raise OMREngineError("未配置 PIANO_OMR_SERVICE_URL")
    payload, content_type = _encode_multipart(
        [("pdf_file", pdf_path.name, pdf_path.read_bytes(), "application/pdf")]
    )
    req = urllib.request.Request(
        f"{base}/render-and-recognize",
        data=payload,
        method="POST",
        headers={"Content-Type": content_type},
    )
    return _read_omr_response(req, timeout_sec=timeout_sec)


def call_omr_recognize_pdf_page(
    service_url: str,
    pdf_path: Path,
    page_num: int,
    timeout_sec: int = 600,
    empty_details: list[str] | None = None,
) -> tuple[bytes | None, str]:
    """POST raw PDF to {service_url}/render-and-recognize-page?page=N and return (xml_bytes|None, engine)."""
    base = service_url.strip().rstrip("/")
    if not base:
        raise OMREngineError("未配置 PIANO_OMR_SERVICE_URL")
    pdf_bytes = pdf_path.read_bytes()
    payload, content_type = _encode_multipart(
        [("pdf_file", pdf_path.name, pdf_bytes, "application/pdf")]
    )
    url = f"{base}/render-and-recognize-page?page={int(page_num)}"
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={"Content-Type": content_type},
    )
    record_omr_log(
        f"-> POST {url} (pdf={len(pdf_bytes) / 1024:.1f} KB, timeout={timeout_sec}s)"
    )
    t0 = time.monotonic()
    try:
        with _open_omr_request(req, timeout_sec=timeout_sec) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        elapsed = time.monotonic() - t0
        err_body = exc.read().decode("utf-8", errors="replace")[:300]
        record_omr_log(
            f"<- HTTP {exc.code} (p={page_num}, {elapsed:.1f}s): {err_body}",
            level="error",
        )
        if exc.code == 404:
            raise OMRNotFoundError(f"OMR 服务未提供单页接口: HTTP 404 {err_body}") from exc
        raise OMREngineError(f"OMR 服务返回 HTTP {exc.code}: {err_body}") from exc
    except Exception as exc:
        elapsed = time.monotonic() - t0
        msg = f"调用 OMR 服务失败: {exc} (超时 {timeout_sec}s，已耗时 {elapsed:.1f}s)"
        record_omr_log(f"<- 异常 (p={page_num}): {msg}", level="error")
        raise OMREngineError(msg) from exc

    elapsed = time.monotonic() - t0
    try:
        data = json.loads(raw.decode("utf-8"))
        engine = str(data.get("engine") or "homr-v1")
        if data.get("empty"):
            detail = str(data.get("detail") or "").strip()
            if empty_details is not None and detail:
                empty_details.append(f"第 {page_num} 页: {detail}")
            suffix = f" | {detail}" if detail else ""
            record_omr_log(f"<- OK (p={page_num}, empty=true, {elapsed:.1f}s){suffix}")
            return None, engine
        used_fallback = bool(data.get("used_fallback"))
        xml_text = str(data.get("musicxml") or "")
    except Exception as exc:
        record_omr_log(f"<- 解析 JSON 失败 (p={page_num}, {elapsed:.1f}s): {exc}", level="error")
        raise OMREngineError(f"解析 OMR JSON 响应失败: {exc}") from exc

    if not xml_text.strip():
        raise OMREngineError(f"第 {page_num} 页未返回有效 MusicXML 内容")
    fallback_tag = " [原图回退]" if used_fallback else ""
    record_omr_log(f"<- OK (p={page_num}, xml={len(xml_text)} chars, {elapsed:.1f}s){fallback_tag}")
    return xml_text.encode("utf-8"), engine


def merge_musicxml_pages(xml_chunks: list[bytes]) -> bytes:
    """Merge single-page MusicXML documents into one part with sequential measures and page breaks."""
    if not xml_chunks:
        raise OMREngineError("没有可合并的 MusicXML 页面")
    if len(xml_chunks) == 1:
        return xml_chunks[0]

    base_root = ET.fromstring(xml_chunks[0].decode("utf-8", errors="replace"))
    base_part = base_root.find(".//part")
    if base_part is None:
        return xml_chunks[0]

    measure_num = len(base_part.findall("measure"))
    for chunk in xml_chunks[1:]:
        try:
            root = ET.fromstring(chunk.decode("utf-8", errors="replace"))
            part = root.find(".//part")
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

    return ET.tostring(base_root, encoding="utf-8", xml_declaration=True)


def assess_musicxml_quality(xml_bytes: bytes | str) -> dict[str, Any]:
    """Assess single-page or full MusicXML for single-staff collapse and empty measures."""
    text = xml_bytes.decode("utf-8", errors="replace") if isinstance(xml_bytes, bytes) else str(xml_bytes)
    try:
        root = ET.fromstring(text)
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


def resolve_omr_engines(
    homr_url: str | None,
    audiveris_url: str | None,
    primary_engine: str = "auto",
    strict: bool = False,
) -> list[tuple[str, str]]:
    """Return ordered (engine_label, url) pairs for configured OMR services."""
    h_url = (homr_url or "").strip().rstrip("/")
    a_url = (audiveris_url or "").strip().rstrip("/")
    mode = (primary_engine or "auto").strip().lower()

    if strict:
        if mode == "homr":
            return [("homr", h_url)] if h_url else []
        if mode == "audiveris":
            return [("audiveris", a_url)] if a_url else []

    ordered: list[tuple[str, str]] = []
    if mode == "audiveris":
        if a_url:
            ordered.append(("audiveris", a_url))
        if h_url:
            ordered.append(("homr", h_url))
    else:
        if h_url:
            ordered.append(("homr", h_url))
        if a_url:
            ordered.append(("audiveris", a_url))
    return ordered


def musicxml_quality_score(xml_bytes: bytes | str) -> tuple[int, int, int]:
    q = assess_musicxml_quality(xml_bytes)
    return (int(q["systems_with_two_staves"]), int(q["notes"]), -int(q["empty_measures"]))


def parse_job_engine_override(job_engine: str, default_primary: str) -> tuple[bool, str, bool]:
    """
    Parse explicit admin retry engine override encoded in OMRJob.engine.
    Returns (force_omr, primary_mode, strict_engine).
    """
    tag = (job_engine or "").strip().lower()
    if tag == "retry:homr":
        return (True, "homr", True)
    if tag == "retry:audiveris":
        return (True, "audiveris", True)
    if tag == "retry:auto":
        return (True, (default_primary or "auto").strip().lower(), False)
    return (False, (default_primary or "auto").strip().lower(), False)


def _read_omr_response(req: urllib.request.Request, timeout_sec: int) -> tuple[bytes, str]:
    record_omr_log(f"-> {req.get_method()} {req.full_url} (timeout={timeout_sec}s)")
    t0 = time.monotonic()
    try:
        with _open_omr_request(req, timeout_sec=timeout_sec) as resp:
            ctype = (resp.headers.get("Content-Type") or "").lower()
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        elapsed = time.monotonic() - t0
        err_body = exc.read().decode("utf-8", errors="replace")[:300]
        record_omr_log(f"<- HTTP {exc.code} ({elapsed:.1f}s): {err_body}", level="error")
        if exc.code == 404:
            raise OMRNotFoundError(f"OMR 服务返回 HTTP 404: {err_body}") from exc
        raise OMREngineError(f"OMR 服务返回 HTTP {exc.code}: {err_body}") from exc
    except Exception as exc:
        elapsed = time.monotonic() - t0
        msg = f"调用 OMR 服务失败: {exc} (超时 {timeout_sec}s，已耗时 {elapsed:.1f}s)"
        record_omr_log(f"<- 异常: {msg}", level="error")
        raise OMREngineError(msg) from exc

    elapsed = time.monotonic() - t0
    if "application/json" in ctype:
        try:
            data = json.loads(raw.decode("utf-8"))
            xml_text = str(data.get("musicxml") or "")
            engine = str(data.get("engine") or "homr-v1")
        except Exception as exc:
            record_omr_log(f"<- 解析 JSON 失败 ({elapsed:.1f}s): {exc}", level="error")
            raise OMREngineError(f"解析 OMR JSON 响应失败: {exc}") from exc
        if not xml_text.strip():
            raise OMREngineError("OMR 服务未返回有效 MusicXML 内容")
        record_omr_log(f"<- OK ({len(xml_text)} chars, {elapsed:.1f}s)")
        return xml_text.encode("utf-8"), engine

    if not raw.strip():
        raise OMREngineError("OMR 服务返回空响应")
    record_omr_log(f"<- OK (raw={len(raw)} B, {elapsed:.1f}s)")
    return raw, "homr-v1"


def cancel_omr_service_task(service_url: str | None, timeout_sec: float = 5.0) -> dict[str, Any]:
    """Best-effort POST {service_url}/cancel to kill an active Homr subprocess immediately."""
    base = (service_url or "").strip().rstrip("/")
    if not base:
        return {"ok": False, "killed_active_process": False, "error": "未配置 PIANO_OMR_SERVICE_URL"}
    req = urllib.request.Request(f"{base}/cancel", data=b"", method="POST")
    record_omr_log(f"-> POST {base}/cancel (timeout={timeout_sec}s)", level="warning")
    try:
        with _open_omr_request(req, timeout_sec=timeout_sec) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        killed = bool(data.get("killed_active_process"))
        record_omr_log(f"<- OK /cancel (killed_active_process={killed})", level="warning")
        return {"ok": True, "killed_active_process": killed}
    except Exception as exc:
        record_omr_log(f"<- /cancel 失败: {exc}", level="warning")
        return {"ok": False, "killed_active_process": False, "error": str(exc)}


class SerialJobQueue:
    """Thread-safe deduplicating FIFO queue with cooperative cancellation."""

    def __init__(self, handler: Callable[[int], None]) -> None:
        self._handler = handler
        self._queue: queue.Queue[int] = queue.Queue()
        self._lock = threading.Lock()
        self._queued_ids: set[int] = set()
        self._cancelled_ids: set[int] = set()
        self._active_job_id: int | None = None
        self._worker: threading.Thread | None = None

    def _ensure_worker_locked(self) -> None:
        if self._worker is None or not self._worker.is_alive():
            self._worker = threading.Thread(
                target=self._loop,
                name="piano-omr-worker",
                daemon=True,
            )
            self._worker.start()

    def _loop(self) -> None:
        while True:
            job_id = self._queue.get()
            with self._lock:
                if job_id in self._cancelled_ids:
                    self._queued_ids.discard(job_id)
                    self._cancelled_ids.discard(job_id)
                    self._queue.task_done()
                    continue
                self._active_job_id = job_id
            try:
                self._handler(job_id)
            except Exception:
                # Never allow one failing job to terminate the background worker
                pass
            finally:
                with self._lock:
                    if self._active_job_id == job_id:
                        self._active_job_id = None
                    self._queued_ids.discard(job_id)
                    self._cancelled_ids.discard(job_id)
                self._queue.task_done()

    def enqueue(self, job_id: int) -> bool:
        with self._lock:
            if job_id in self._queued_ids:
                return False
            self._cancelled_ids.discard(job_id)
            self._queued_ids.add(job_id)
            self._queue.put(job_id)
            self._ensure_worker_locked()
            return True

    def enqueue_many(self, job_ids: list[int]) -> int:
        added = 0
        for job_id in job_ids:
            if self.enqueue(job_id):
                added += 1
        return added

    def is_cancelled(self, job_id: int) -> bool:
        with self._lock:
            return job_id in self._cancelled_ids

    def cancel_jobs(self, job_ids: list[int]) -> dict[str, Any]:
        target_set = set(job_ids)
        with self._lock:
            hit_active = self._active_job_id is not None and self._active_job_id in target_set
            marked: list[int] = []
            for jid in target_set:
                if jid in self._queued_ids or jid == self._active_job_id:
                    self._cancelled_ids.add(jid)
                    marked.append(jid)
            return {"cancelled_ids": sorted(marked), "hit_active": hit_active}

    def cancel_all(self) -> dict[str, Any]:
        with self._lock:
            marked = set(self._queued_ids)
            hit_active = self._active_job_id is not None
            if self._active_job_id is not None:
                marked.add(self._active_job_id)
            self._cancelled_ids.update(marked)
            return {"cancelled_ids": sorted(marked), "hit_active": hit_active}

    def get_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "active_job_id": self._active_job_id,
                "queued_count": len(self._queued_ids),
                "cancelled_count": len(self._cancelled_ids),
            }

    def wait_idle(self, timeout: float | None = None) -> None:
        if timeout is None:
            self._queue.join()
            return
        done = threading.Event()

        def _joiner() -> None:
            self._queue.join()
            done.set()

        t = threading.Thread(target=_joiner, daemon=True)
        t.start()
        done.wait(timeout=timeout)
