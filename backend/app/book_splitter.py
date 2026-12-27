"""
Pure-Python + lazy-pypdf songbook PDF analyzer and slicer.

Detects piece start pages, titles, and key signatures from text-layered PDF
songbooks without external dependencies (reuses existing pypdf lazily inside
I/O helpers so unit tests run cleanly without pypdf installed).
"""
from __future__ import annotations

import io
import math
import re
import statistics
from dataclasses import dataclass
from pathlib import Path
from typing import Any

KEY_SIG_RE = re.compile(r"(?:[升降#b♯♭]?[A-Ga-g]|[A-Ga-g][#b♯♭]?)\s*[大小]调")
JIANPU_KEY_RE = re.compile(r"1\s*=\s*([#b♯♭]?[A-Ga-g]|[A-Ga-g][#b♯♭]?)")
PURE_KEY_SIG_RE = re.compile(r"^(?:[升降#b♯♭]?[A-Ga-g]|[A-Ga-g][#b♯♭]?)\s*[大小]调$")
SUB_PAGE_NUM_RE = re.compile(r"^(?:[2-9]|[12]\d)$")
PIANO_WORD_RE = re.compile(r"\bPiano\b", flags=re.IGNORECASE)
PNO_WORD_RE = re.compile(r"\bPno\.?", flags=re.IGNORECASE)
BOOK_TITLE_QUOTE_RE = re.compile(r"《([^》]{1,24})》")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
PURE_SYMBOLS_RE = re.compile(r"^[\d\s\-–—_.,:;!?()（）\[\]【】·/\\|#b♯♭&=+*]+$")
PROSE_PUNCT_RE = re.compile(r"[，。！？；：]")
TOC_DOTS_RE = re.compile(r"(?:\.{3,}|…{2,})")

TITLE_BLACKLIST_SUBSTRINGS = (
    "右手重点",
    "左手重点",
    "【数字】",
    "音符上方",
    "版权号",
    "思思老师",
    "著作",
    "侵权",
    "禁止",
    "全曲需要",
    "本曲需要",
    "Piano",
    "Pno.",
    "Ped.",
)

TEMPLATE_HEADER_MARKERS = (
    "右手重点",
    "左手重点",
    "【数字】代表",
    "音符上方数字",
    "本曲需要踩踏板",
    "全曲需要弹降",
    "全曲需要弹升",
)

FRONT_MATTER_MARKERS = (
    "目录",
    "CONTENTS",
    "前言",
    "序言",
    "使用说明",
    "封面",
)


@dataclass
class TextSpan:
    text: str
    x_norm: float
    y_top_norm: float
    font_size: float


@dataclass
class PageTextInfo:
    page_num: int  # 1-indexed
    full_text: str
    spans: list[TextSpan]


@dataclass
class DetectedPiece:
    id: str
    title: str
    composer: str
    key_signature: str
    start_page: int  # 1-indexed inclusive
    end_page: int    # 1-indexed inclusive
    include: bool
    is_front_matter: bool
    confidence: float
    reason: str


def extract_key_signature(text: str) -> str:
    """Extract normalized key signature such as 'd小调', 'C大调', '降B大调', or Jianpu '1=D'."""
    raw = text or ""
    match = KEY_SIG_RE.search(raw)
    if match:
        return re.sub(r"\s+", "", match.group(0))
    jianpu = JIANPU_KEY_RE.search(raw)
    if jianpu:
        return f"1={jianpu.group(1)}"
    return ""


def _safe_decrypt_reader(reader: Any) -> None:
    """Attempt empty-password decryption for owner-locked PDFs (no open password)."""
    if getattr(reader, "is_encrypted", False):
        try:
            reader.decrypt("")
        except Exception:
            pass


def transform_pdf_point(
    cm: Any,
    tm: Any,
    font_size: float,
    x0_box: float,
    y0_box: float,
    width: float,
    height: float,
) -> tuple[float, float, float]:
    """Apply PDF CTM (cm) * text matrix (tm) and return (x_norm, y_top_norm, eff_font_size)."""
    try:
        cm_vals = [float(cm[i]) for i in range(6)] if cm and len(cm) >= 6 else [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
        tm_vals = [float(tm[i]) for i in range(6)] if tm and len(tm) >= 6 else [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
        tx, ty = tm_vals[4], tm_vals[5]
        abs_x = cm_vals[0] * tx + cm_vals[2] * ty + cm_vals[4]
        abs_y = cm_vals[1] * tx + cm_vals[3] * ty + cm_vals[5]

        # Combined linear 2x2 matrix: cm * tm
        a = cm_vals[0] * tm_vals[0] + cm_vals[2] * tm_vals[1]
        b = cm_vals[1] * tm_vals[0] + cm_vals[3] * tm_vals[1]
        c = cm_vals[0] * tm_vals[2] + cm_vals[2] * tm_vals[3]
        d = cm_vals[1] * tm_vals[2] + cm_vals[3] * tm_vals[3]
        scale = max(math.hypot(a, b), math.hypot(c, d), 1e-6)

        safe_w = max(1.0, float(width))
        safe_h = max(1.0, float(height))
        x_norm = max(0.0, min(1.0, (abs_x - x0_box) / safe_w))
        y_top_norm = max(0.0, min(1.0, 1.0 - (abs_y - y0_box) / safe_h))
        eff_size = abs(float(font_size or 0.0)) * scale
        return x_norm, y_top_norm, eff_size
    except Exception:
        return 0.5, 0.5, abs(float(font_size or 0.0))


def _is_cjk_char(ch: str) -> bool:
    return bool(ch and CJK_RE.match(ch))


def merge_line_spans(spans: list[TextSpan]) -> list[TextSpan]:
    """Cluster same-line spans and merge adjacent CJK/Latin fragments (e.g. char-by-char titles)."""
    cleaned = [s for s in spans if s.text and s.text.strip()]
    if len(cleaned) <= 1:
        return cleaned

    sorted_by_y = sorted(cleaned, key=lambda s: (s.y_top_norm, s.x_norm))
    lines: list[list[TextSpan]] = []
    for sp in sorted_by_y:
        placed = False
        for line in lines:
            avg_y = sum(item.y_top_norm for item in line) / len(line)
            if abs(sp.y_top_norm - avg_y) <= 0.012:
                line.append(sp)
                placed = True
                break
        if not placed:
            lines.append([sp])

    merged: list[TextSpan] = []
    for line in lines:
        line.sort(key=lambda s: s.x_norm)
        acc_text = line[0].text.strip()
        acc_x = line[0].x_norm
        acc_y_sum = line[0].y_top_norm
        acc_count = 1
        acc_size = line[0].font_size
        prev_x = line[0].x_norm

        for sp in line[1:]:
            frag = sp.text.strip()
            if not frag:
                continue
            dx = sp.x_norm - prev_x
            s1 = max(acc_size, 0.0)
            s2 = max(sp.font_size, 0.0)
            sizes_close = (s1 == 0.0 or s2 == 0.0) or (max(s1, s2) / max(min(s1, s2), 1e-6) <= 1.45)

            if 0.0 <= dx <= 0.14 and sizes_close:
                join_no_space = _is_cjk_char(acc_text[-1]) or _is_cjk_char(frag[0])
                acc_text = f"{acc_text}{frag}" if join_no_space else f"{acc_text} {frag}"
                acc_y_sum += sp.y_top_norm
                acc_count += 1
                acc_size = max(acc_size, sp.font_size)
                prev_x = sp.x_norm
            else:
                merged.append(
                    TextSpan(
                        text=acc_text,
                        x_norm=acc_x,
                        y_top_norm=acc_y_sum / acc_count,
                        font_size=acc_size,
                    )
                )
                acc_text = frag
                acc_x = sp.x_norm
                acc_y_sum = sp.y_top_norm
                acc_count = 1
                acc_size = sp.font_size
                prev_x = sp.x_norm

        merged.append(
            TextSpan(
                text=acc_text,
                x_norm=acc_x,
                y_top_norm=acc_y_sum / acc_count,
                font_size=acc_size,
            )
        )

    merged.sort(key=lambda s: (s.y_top_norm, s.x_norm))
    return merged


def _is_blacklisted_title(text: str) -> bool:
    clean = text.strip()
    if not clean or len(clean) < 2:
        return True
    lower = clean.lower()
    for token in TITLE_BLACKLIST_SUBSTRINGS:
        if token.lower() in lower:
            return True
    if re.search(r"【\d+", clean):
        return True
    if PURE_SYMBOLS_RE.match(clean):
        return True
    if PURE_KEY_SIG_RE.match(clean):
        return True
    if len(clean) > 26 and PROSE_PUNCT_RE.search(clean):
        return True
    # Also reject obvious prose sentences even if shorter
    if clean.endswith(("。", "，", "；")) and len(clean) > 12:
        return True
    return False


def extract_page_title(page: PageTextInfo) -> tuple[str, float]:
    """Return (best_title, score) preferring large centered header spans over inline quotes."""
    candidates: list[tuple[str, float]] = []

    valid_sizes = [s.font_size for s in page.spans if s.font_size > 0 and s.text.strip()]
    median_size = statistics.median(valid_sizes) if valid_sizes else 0.0

    top_spans = [s for s in page.spans if s.y_top_norm <= 0.34 and s.text.strip()]
    for span in top_spans:
        clean = re.sub(r"\s+", " ", span.text).strip()
        # Strip wrapping 《》 if the entire span is a single quoted title
        if clean.startswith("《") and clean.endswith("》") and clean.count("《") == 1:
            clean = clean[1:-1].strip()
        if _is_blacklisted_title(clean):
            continue

        score = 0.0
        if median_size > 0 and span.font_size > 0:
            ratio = span.font_size / median_size
            if ratio >= 1.35:
                score += 4.0
            elif ratio >= 1.15:
                score += 2.0
        if 0.22 <= span.x_norm <= 0.65:
            score += 2.5
        if 2 <= len(clean) <= 20:
            score += 2.0
        if CJK_RE.search(clean):
            score += 1.0
        candidates.append((clean, score))

    # Fallback to first 12 non-empty lines if spans lack coordinates / produced no candidates
    if not candidates:
        lines = [ln.strip() for ln in (page.full_text or "").splitlines() if ln.strip()][:12]
        for idx, line in enumerate(lines):
            clean = re.sub(r"\s+", " ", line).strip()
            if clean.startswith("《") and clean.endswith("》") and clean.count("《") == 1:
                clean = clean[1:-1].strip()
            if _is_blacklisted_title(clean):
                continue
            score = 2.0 if 2 <= len(clean) <= 20 else 0.5
            if CJK_RE.search(clean):
                score += 1.0
            if idx <= 4:
                score += 0.5
            candidates.append((clean, score))

    best_title = ""
    best_score = 0.0
    if candidates:
        candidates.sort(key=lambda pair: (pair[1], -len(pair[0])), reverse=True)
        best_title, best_score = candidates[0]

    # Prefer large/centered title span first; only fall back to leading 《...》 quote if weak
    if best_score < 3.0:
        head_text = (page.full_text or "").strip()[:200]
        lead_match = re.match(r"^(?:[\s\S]{0,20})《([^》]{1,24})》", head_text)
        if lead_match:
            quoted = lead_match.group(1).strip()
            if quoted and not _is_blacklisted_title(quoted):
                return quoted, 3.0

    return best_title, best_score


def is_front_matter_page(page: PageTextInfo) -> bool:
    """Detect cover, preface, or table-of-contents pages in the first 10 pages."""
    if page.page_num > 10:
        return False
    text = page.full_text or ""
    upper = text.upper()
    has_music_marker = bool(
        PIANO_WORD_RE.search(text)
        or PNO_WORD_RE.search(text)
        or "右手重点" in text
        or "左手重点" in text
    )
    if has_music_marker:
        return False

    for marker in FRONT_MATTER_MARKERS:
        if marker in text or marker in upper:
            return True

    if len(TOC_DOTS_RE.findall(text)) >= 3:
        return True
    return False


def _has_top_left_sub_page_number(page: PageTextInfo) -> bool:
    for span in page.spans:
        clean = span.text.strip()
        if (
            0.0 <= span.x_norm <= 0.22
            and 0.0 <= span.y_top_norm <= 0.16
            and SUB_PAGE_NUM_RE.match(clean)
        ):
            return True
    return False


def score_piece_start_page(page: PageTextInfo) -> tuple[float, str]:
    """Compute heuristic score indicating whether a page begins a new piano piece."""
    text = page.full_text or ""
    compact_text = re.sub(r"\s+", "", text)
    score = 0.0
    reasons: list[str] = []

    template_hits = sum(1 for m in TEMPLATE_HEADER_MARKERS if m in compact_text)
    if template_hits > 0:
        score += min(5.0, template_hits * 2.0)
        reasons.append("教学模板曲头")

    head_text = text[:260]
    if BOOK_TITLE_QUOTE_RE.search(head_text):
        score += 1.5
        reasons.append("曲名简介")

    has_piano = bool(PIANO_WORD_RE.search(text))
    has_pno = bool(PNO_WORD_RE.search(text))
    if has_piano:
        score += 1.5
        reasons.append("Piano标识")
    elif has_pno:
        score -= 1.0

    has_sub_page = _has_top_left_sub_page_number(page)
    if has_sub_page:
        score -= 3.0
        reasons.append("续页页码")

    _title, title_score = extract_page_title(page)
    if title_score >= 5.0 and not has_sub_page:
        score += 2.5
        reasons.append("大字居中标题")

    return score, " / ".join(reasons) if reasons else "启发式评分"


def analyze_extracted_pages(
    pages: list[PageTextInfo],
    outlines: list[tuple[str, int]] | None = None,
) -> tuple[str, list[DetectedPiece]]:
    """Classify extracted page infos into candidate pieces using outlines or layout heuristics."""
    total = len(pages)
    if total == 0:
        return "manual_fallback", []

    # 1. Prefer PDF outline/bookmarks if >= 2 distinct valid start pages exist
    if outlines:
        seen_pages: set[int] = set()
        valid_outlines: list[tuple[str, int]] = []
        for raw_title, p_num in outlines:
            clean_title = re.sub(r"\s+", " ", (raw_title or "")).strip()
            if 1 <= p_num <= total and p_num not in seen_pages:
                seen_pages.add(p_num)
                valid_outlines.append((clean_title or f"第 {p_num} 页曲目", p_num))
        valid_outlines.sort(key=lambda item: item[1])

        if len(valid_outlines) >= 2:
            pieces: list[DetectedPiece] = []
            idx_counter = 1
            if valid_outlines[0][1] > 1:
                pieces.append(
                    DetectedPiece(
                        id=f"p{idx_counter}",
                        title="封面与目录（默认跳过）",
                        composer="",
                        key_signature="",
                        start_page=1,
                        end_page=valid_outlines[0][1] - 1,
                        include=False,
                        is_front_matter=True,
                        confidence=0.9,
                        reason="书签前导页",
                    )
                )
                idx_counter += 1

            for i, (title, start_p) in enumerate(valid_outlines):
                end_p = valid_outlines[i + 1][1] - 1 if i + 1 < len(valid_outlines) else total
                key_sig = extract_key_signature(pages[start_p - 1].full_text)
                pieces.append(
                    DetectedPiece(
                        id=f"p{idx_counter}",
                        title=title,
                        composer="",
                        key_signature=key_sig,
                        start_page=start_p,
                        end_page=max(start_p, end_p),
                        include=True,
                        is_front_matter=False,
                        confidence=0.95,
                        reason="PDF书签目录",
                    )
                )
                idx_counter += 1
            return "pdf_outline", pieces

    # 2. Text-layer multi-signal heuristic analysis
    starts: list[tuple[PageTextInfo, float, str]] = []
    for page in pages:
        if is_front_matter_page(page):
            continue
        score, reason = score_piece_start_page(page)
        if score >= 2.0:
            starts.append((page, score, reason))

    if not starts:
        return (
            "manual_fallback",
            [
                DetectedPiece(
                    id="p1",
                    title="整本待手动拆分",
                    composer="",
                    key_signature="",
                    start_page=1,
                    end_page=total,
                    include=True,
                    is_front_matter=False,
                    confidence=0.2,
                    reason="未检测到文字层曲头，请手动拆分",
                )
            ],
        )

    pieces = []
    idx_counter = 1
    first_start_page = starts[0][0].page_num
    if first_start_page > 1:
        pieces.append(
            DetectedPiece(
                id=f"p{idx_counter}",
                title="封面与目录（默认跳过）",
                composer="",
                key_signature="",
                start_page=1,
                end_page=first_start_page - 1,
                include=False,
                is_front_matter=True,
                confidence=0.85,
                reason="前置封面/目录页",
            )
        )
        idx_counter += 1

    for i, (start_page_info, score, reason) in enumerate(starts):
        p_start = start_page_info.page_num
        p_end = starts[i + 1][0].page_num - 1 if i + 1 < len(starts) else total
        title, _tscore = extract_page_title(start_page_info)
        key_sig = extract_key_signature(start_page_info.full_text)
        confidence = round(min(0.98, max(0.45, score / 6.0)), 2)
        pieces.append(
            DetectedPiece(
                id=f"p{idx_counter}",
                title=title or f"第 {p_start} 页曲目",
                composer="",
                key_signature=key_sig,
                start_page=p_start,
                end_page=max(p_start, p_end),
                include=True,
                is_front_matter=False,
                confidence=confidence,
                reason=reason,
            )
        )
        idx_counter += 1

    return "text_layout_heuristic", pieces


# ---------- Lazy pypdf I/O helpers ----------


def extract_pdf_outlines(reader: Any) -> list[tuple[str, int]]:
    """Recursively traverse pypdf outline entries into (title, 1-based page_num)."""
    results: list[tuple[str, int]] = []
    outline = getattr(reader, "outline", None)
    if not outline:
        return results

    def walk(items: Any) -> None:
        if not isinstance(items, (list, tuple)):
            return
        for item in items:
            if isinstance(item, (list, tuple)):
                walk(item)
                continue
            title = getattr(item, "title", None)
            if not title and isinstance(item, dict):
                title = item.get("/Title")
            try:
                page_idx = reader.get_destination_page_number(item)
            except Exception:
                page_idx = None
            if title and isinstance(page_idx, int) and page_idx >= 0:
                results.append((str(title), page_idx + 1))

    walk(outline)
    return results


def _extract_single_page_text_and_spans(page: Any) -> tuple[str, list[TextSpan]]:
    box = page.mediabox
    width = max(1.0, float(box.width))
    height = max(1.0, float(box.height))
    x0_box = float(box.left)
    y0_box = float(box.bottom)

    raw_spans: list[TextSpan] = []

    def visitor_body(text: str, cm: Any, tm: Any, _font_dict: Any, font_size: float) -> None:
        clean = (text or "").strip()
        if not clean:
            return
        x_norm, y_top_norm, eff_size = transform_pdf_point(
            cm, tm, font_size, x0_box, y0_box, width, height
        )
        raw_spans.append(TextSpan(text=clean, x_norm=x_norm, y_top_norm=y_top_norm, font_size=eff_size))

    full_text = ""
    try:
        full_text = page.extract_text(visitor_text=visitor_body) or ""
    except Exception:
        try:
            full_text = page.extract_text() or ""
        except Exception:
            full_text = ""

    return full_text, merge_line_spans(raw_spans)


def extract_page_infos_from_pdf(pdf_path: Path) -> tuple[list[PageTextInfo], list[tuple[str, int]]]:
    """Extract per-page text, transformed coordinates/font sizes, and outlines via lazy pypdf."""
    from pypdf import PdfReader

    reader = PdfReader(str(pdf_path))
    _safe_decrypt_reader(reader)
    outlines = extract_pdf_outlines(reader)
    pages: list[PageTextInfo] = []

    for idx, page in enumerate(reader.pages):
        full_text, merged_spans = _extract_single_page_text_and_spans(page)
        pages.append(PageTextInfo(page_num=idx + 1, full_text=full_text, spans=merged_spans))

    return pages, outlines


def inspect_single_pdf_first_page(pdf_path: Path) -> dict[str, Any]:
    """Inspect a single-piece PDF's page count, metadata, and page-1 title/key via lazy pypdf."""
    from pypdf import PdfReader

    reader = PdfReader(str(pdf_path))
    _safe_decrypt_reader(reader)
    page_count = len(reader.pages)

    meta_title = ""
    meta_author = ""
    meta = getattr(reader, "metadata", None)
    if meta is not None:
        raw_title = getattr(meta, "title", None)
        if not raw_title and isinstance(meta, dict):
            raw_title = meta.get("/Title")
        raw_author = getattr(meta, "author", None)
        if not raw_author and isinstance(meta, dict):
            raw_author = meta.get("/Author")
        meta_title = str(raw_title).strip() if raw_title else ""
        meta_author = str(raw_author).strip() if raw_author else ""

    if page_count <= 0:
        return {
            "page_count": 0,
            "pdf_text_title": "",
            "pdf_text_title_score": 0.0,
            "pdf_meta_title": meta_title,
            "pdf_meta_author": meta_author,
            "key_signature": "",
            "text_chars": 0,
        }

    full_text, merged_spans = _extract_single_page_text_and_spans(reader.pages[0])
    page_info = PageTextInfo(page_num=1, full_text=full_text, spans=merged_spans)
    title, title_score = extract_page_title(page_info)
    key_sig = extract_key_signature(full_text)

    return {
        "page_count": page_count,
        "pdf_text_title": title,
        "pdf_text_title_score": title_score,
        "pdf_meta_title": meta_title,
        "pdf_meta_author": meta_author,
        "key_signature": key_sig,
        "text_chars": len(full_text.strip()),
    }


def analyze_pdf_book(pdf_path: Path) -> tuple[int, str, list[DetectedPiece]]:
    """Analyze a PDF songbook and return (page_count, detected_method, candidate_pieces)."""
    pages, outlines = extract_page_infos_from_pdf(pdf_path)
    method, pieces = analyze_extracted_pages(pages, outlines)
    return len(pages), method, pieces


def extract_single_page_pdf_bytes(pdf_path: Path, page_num: int) -> bytes:
    """Extract a single 1-indexed page from pdf_path into an in-memory PDF byte stream."""
    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(str(pdf_path))
    _safe_decrypt_reader(reader)
    total = len(reader.pages)
    if page_num < 1 or page_num > total:
        raise ValueError(f"页码超出范围（1..{total}）")

    writer = PdfWriter()
    writer.add_page(reader.pages[page_num - 1])
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def slice_pdf_to_file(reader: Any, start_page: int, end_page: int, out_path: Path) -> int:
    """Write 1-indexed inclusive [start_page..end_page] from an open PdfReader to out_path."""
    from pypdf import PdfWriter

    total = len(reader.pages)
    if start_page < 1 or end_page < start_page or end_page > total:
        raise ValueError(f"页码范围无效：{start_page}..{end_page}（共 {total} 页）")

    writer = PdfWriter()
    for p in range(start_page - 1, end_page):
        writer.add_page(reader.pages[p])

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as fh:
        writer.write(fh)
    return end_page - start_page + 1
