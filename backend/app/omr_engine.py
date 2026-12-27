"""
Pure-stdlib HTTP adapter for an optional containerized OMR service
(Homr / oemer / Audiveris running under `docker compose --profile omr`).
"""
from __future__ import annotations

import json
import queue
import shutil
import subprocess
import threading
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable


class OMREngineError(RuntimeError):
    """Raised when rendering or calling the external OMR service fails."""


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


def check_omr_service_health(service_url: str | None, timeout_sec: float = 3.0) -> dict[str, Any]:
    """Check whether the optional OMR microservice is reachable."""
    base = (service_url or "").strip().rstrip("/")
    if not base:
        return {
            "configured": False,
            "available": False,
            "engine": "",
            "detail": "未配置 PIANO_OMR_SERVICE_URL",
        }
    req = urllib.request.Request(f"{base}/health", method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw) if raw.strip().startswith("{") else {}
            return {
                "configured": True,
                "available": resp.status == 200,
                "engine": str(data.get("engine") or "omr-http"),
                "detail": "OMR 服务在线",
            }
    except Exception as exc:
        return {
            "configured": True,
            "available": False,
            "engine": "",
            "detail": f"OMR 服务不可达: {exc}",
        }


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
    timeout_sec: int = 300,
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


def _read_omr_response(req: urllib.request.Request, timeout_sec: int) -> tuple[bytes, str]:
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            ctype = (resp.headers.get("Content-Type") or "").lower()
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")[:300]
        raise OMREngineError(f"OMR 服务返回 HTTP {exc.code}: {err_body}") from exc
    except Exception as exc:
        raise OMREngineError(f"调用 OMR 服务失败: {exc}") from exc

    if "application/json" in ctype:
        try:
            data = json.loads(raw.decode("utf-8"))
            xml_text = str(data.get("musicxml") or "")
            engine = str(data.get("engine") or "homr-v1")
        except Exception as exc:
            raise OMREngineError(f"解析 OMR JSON 响应失败: {exc}") from exc
        if not xml_text.strip():
            raise OMREngineError("OMR 服务未返回有效 MusicXML 内容")
        return xml_text.encode("utf-8"), engine

    if not raw.strip():
        raise OMREngineError("OMR 服务返回空响应")
    return raw, "homr-v1"


class SerialJobQueue:
    """Thread-safe deduplicating FIFO queue processed by a single daemon worker thread."""

    def __init__(self, handler: Callable[[int], None]) -> None:
        self._handler = handler
        self._queue: queue.Queue[int] = queue.Queue()
        self._lock = threading.Lock()
        self._queued_ids: set[int] = set()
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
            try:
                self._handler(job_id)
            except Exception:
                # Never allow one failing job to terminate the background worker
                pass
            finally:
                with self._lock:
                    self._queued_ids.discard(job_id)
                self._queue.task_done()

    def enqueue(self, job_id: int) -> bool:
        with self._lock:
            if job_id in self._queued_ids:
                return False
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
