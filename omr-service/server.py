"""
Optional containerized OMR microservice for Piano Studio (x86_64 fnOS).

Run via:
  docker compose --profile omr up -d --build

Set in `.env`:
  PIANO_OMR_SERVICE_URL=http://omr:8090

Endpoints:
  GET  /health                    -> service & engine availability
  POST /recognize                 -> accepts cleaned PNG image(s), returns MusicXML
  POST /render-and-recognize      -> accepts PDF, renders pages, strips colored notes & watermarks, runs Homr
  POST /render-and-recognize-page -> accepts PDF + ?page=N, renders and recognizes a single page
"""
from __future__ import annotations

import asyncio
import importlib.util
import re
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import JSONResponse

app = FastAPI(title="Piano Studio OMR Service", version="0.1.0")

_EMPTY_PAGE_MARKERS = ("No staffs found", "No noteheads or clefs found", "NoStaffDetectedError")


def _has_onnxruntime() -> bool:
    return importlib.util.find_spec("onnxruntime") is not None


def _page_sort_key(path: Path) -> tuple[int, str]:
    match = re.search(r"-(\d+)\.png$", path.name, flags=re.IGNORECASE)
    return (int(match.group(1)) if match else 0, path.name)


def _clean_score_image(src_png: Path, dst_png: Path, max_chroma: int = 42, max_lum: int = 185) -> None:
    """Strip colored teaching annotations, light-gray watermarks, and dark screenshot borders."""
    from PIL import Image

    with Image.open(src_png) as img:
        rgb = img.convert("RGB")
        try:
            import numpy as np  # type: ignore

            arr = np.asarray(rgb, dtype=np.int16)
            hi = arr.max(axis=2)
            lo = arr.min(axis=2)
            lum = (arr[:, :, 0] * 77 + arr[:, :, 1] * 150 + arr[:, :, 2] * 29) >> 8
            ink = ((hi - lo) <= max_chroma) & (lum <= max_lum)
            mask = np.where(ink, 0, 255).astype(np.uint8)
            Image.fromarray(mask, mode="L").save(dst_png, format="PNG")
            return
        except ImportError:
            pass

        w, h = rgb.size
        raw = rgb.tobytes()

    total = w * h
    mask_bytes = bytearray([255]) * total
    for i in range(total):
        b0 = i * 3
        r, g, b = raw[b0], raw[b0 + 1], raw[b0 + 2]
        hi = max(r, g, b)
        lo = min(r, g, b)
        lum = (r * 77 + g * 150 + b * 29) >> 8
        if (hi - lo) <= max_chroma and lum <= max_lum:
            mask_bytes[i] = 0

    out = Image.frombytes("L", (w, h), bytes(mask_bytes))
    out.save(dst_png, format="PNG")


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


def _run_homr_single_image(img: Path, work_dir: Path, homr_bin: str) -> Path | None:
    expected_xml = img.with_suffix(".musicxml")
    expected_xml.unlink(missing_ok=True)
    proc = subprocess.run(
        [homr_bin, "--no-title", str(img)],
        cwd=str(work_dir),
        capture_output=True,
        text=True,
        timeout=600,
    )
    if expected_xml.exists() and expected_xml.stat().st_size > 0:
        return expected_xml

    combined = f"{proc.stderr or ''}\n{proc.stdout or ''}"
    if proc.returncode == 2 and any(marker in combined for marker in _EMPTY_PAGE_MARKERS):
        return None

    err_tail = combined.strip()[-400:]
    raise RuntimeError(f"Homr 识别失败（{img.name}, exit={proc.returncode}）: {err_tail}")


def _run_homr_on_images(images: list[Path], work_dir: Path) -> str:
    homr_bin = shutil.which("homr")
    if not homr_bin:
        raise HTTPException(status_code=503, detail="homr CLI 未安装")
    if not _has_onnxruntime():
        raise HTTPException(status_code=503, detail="onnxruntime 未安装，请安装 homr[cpu]")

    xml_outputs: list[Path] = []
    for img in images:
        xml_path = _run_homr_single_image(img, work_dir, homr_bin)
        if xml_path is not None:
            xml_outputs.append(xml_path)

    if not xml_outputs:
        raise RuntimeError("所有页面均未检测到有效五线谱，无法生成 MusicXML")

    return _merge_musicxml_pages(xml_outputs)


def _recognize_bytes_sync(payloads: list[tuple[str, bytes]]) -> tuple[int, str]:
    with tempfile.TemporaryDirectory(prefix="piano_omr_") as tmp:
        work = Path(tmp)
        saved: list[Path] = []
        for name, data in payloads:
            p = work / name
            p.write_bytes(data)
            saved.append(p)
        musicxml = _run_homr_on_images(saved, work)
        return len(saved), musicxml


def _render_and_recognize_pdf_sync(pdf_bytes: bytes) -> tuple[int, str]:
    if not shutil.which("pdftoppm"):
        raise HTTPException(status_code=503, detail="pdftoppm 未安装")

    with tempfile.TemporaryDirectory(prefix="piano_omr_pdf_") as tmp:
        work = Path(tmp)
        pdf_path = work / "input.pdf"
        pdf_path.write_bytes(pdf_bytes)

        raw_dir = work / "raw"
        clean_dir = work / "clean"
        raw_dir.mkdir(parents=True, exist_ok=True)
        clean_dir.mkdir(parents=True, exist_ok=True)

        proc = subprocess.run(
            ["pdftoppm", "-png", "-r", "220", "-f", "1", "-l", "20", str(pdf_path), str(raw_dir / "page")],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if proc.returncode != 0:
            raise HTTPException(status_code=400, detail=f"pdftoppm 失败: {(proc.stderr or proc.stdout)[:300]}")

        raw_pngs = sorted(raw_dir.glob("page-*.png"), key=_page_sort_key)
        if not raw_pngs:
            raise HTTPException(status_code=400, detail="PDF 未渲染出有效页面")

        cleaned: list[Path] = []
        for raw_png in raw_pngs:
            dst = clean_dir / raw_png.name
            _clean_score_image(raw_png, dst)
            cleaned.append(dst)

        musicxml = _run_homr_on_images(cleaned, work)
        return len(cleaned), musicxml


def _render_and_recognize_pdf_page_sync(pdf_bytes: bytes, page: int) -> dict[str, object]:
    if not shutil.which("pdftoppm"):
        raise HTTPException(status_code=503, detail="pdftoppm 未安装")
    homr_bin = shutil.which("homr")
    if not homr_bin:
        raise HTTPException(status_code=503, detail="homr CLI 未安装")
    if not _has_onnxruntime():
        raise HTTPException(status_code=503, detail="onnxruntime 未安装，请安装 homr[cpu]")

    with tempfile.TemporaryDirectory(prefix="piano_omr_p_") as tmp:
        work = Path(tmp)
        pdf_path = work / "input.pdf"
        pdf_path.write_bytes(pdf_bytes)

        raw_dir = work / "raw"
        clean_dir = work / "clean"
        raw_dir.mkdir(parents=True, exist_ok=True)
        clean_dir.mkdir(parents=True, exist_ok=True)

        proc = subprocess.run(
            [
                "pdftoppm",
                "-png",
                "-r",
                "220",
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
            raise HTTPException(status_code=400, detail=f"pdftoppm 失败: {(proc.stderr or proc.stdout)[:300]}")

        raw_pngs = sorted(raw_dir.glob("page-*.png"), key=_page_sort_key)
        if not raw_pngs:
            return {"engine": "homr-v1", "page": page, "empty": True, "musicxml": ""}

        dst = clean_dir / f"page-{page}.png"
        _clean_score_image(raw_pngs[0], dst)
        xml_path = _run_homr_single_image(dst, work, homr_bin)
        if xml_path is None:
            return {"engine": "homr-v1", "page": page, "empty": True, "musicxml": ""}
        return {
            "engine": "homr-v1",
            "page": page,
            "empty": False,
            "musicxml": xml_path.read_text(encoding="utf-8", errors="replace"),
        }


@app.get("/health")
def health():
    has_homr = shutil.which("homr") is not None
    has_ort = _has_onnxruntime()
    return {
        "status": "ok" if (has_homr and has_ort) else "degraded",
        "engine": "homr-v1",
        "homr_installed": has_homr,
        "onnxruntime_installed": has_ort,
        "pdftoppm_installed": shutil.which("pdftoppm") is not None,
    }


@app.post("/recognize")
async def recognize(files: list[UploadFile] = File(...)):
    if not files:
        raise HTTPException(status_code=400, detail="请至少上传一张乐谱图片")

    payloads: list[tuple[str, bytes]] = []
    for idx, up in enumerate(files, start=1):
        payloads.append((f"page-{idx:03d}.png", await up.read()))

    try:
        page_count, musicxml = await asyncio.to_thread(_recognize_bytes_sync, payloads)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    return JSONResponse({"engine": "homr-v1", "pages": page_count, "musicxml": musicxml})


@app.post("/render-and-recognize")
async def render_and_recognize(pdf_file: UploadFile = File(...)):
    pdf_bytes = await pdf_file.read()
    try:
        page_count, musicxml = await asyncio.to_thread(_render_and_recognize_pdf_sync, pdf_bytes)
    except HTTPException:
        raise
    except Exception as exc:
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
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    return JSONResponse(result)
