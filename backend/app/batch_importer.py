"""
Pure-Python + lazy-pypdf batch score importer.

Supports three input modes:
  1. Multi-file upload (PDFs + optional same-stem alignment tracks)
  2. ZIP archive upload (UTF-8 / GB18030 Chinese filenames, subfolder tags, zip-slip guard)
  3. Server directory scan (read-only over /data/batch_import/)
"""
from __future__ import annotations

import re
import unicodedata
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .book_splitter import extract_key_signature, inspect_single_pdf_first_page

ALIGN_EXTENSIONS = {".mid", ".midi", ".musicxml", ".xml", ".mxl", ".json"}
ALIGN_PRIORITY = {
    ".mid": 0,
    ".midi": 1,
    ".musicxml": 2,
    ".xml": 3,
    ".mxl": 4,
    ".json": 5,
}

GENERIC_NAME_RE = re.compile(
    r"^(?:(?:page|p|split|part|scan|img|doc|file|untitled|未命名|新建文档)[\s_\-]*\d+(?:[\s_\-]+\d+)*|\d+(?:[\s_\-]+\d+)*|untitled|未命名|新建文档)$",
    flags=re.IGNORECASE,
)

LEADING_INDEX_RE = re.compile(
    r"^(?:第\s*\d+\s*[首课章曲]\s*[\-_.、\s]*|[Pp]\s*\d{1,4}\s*[\-_.、\s]+|\(\d{1,4}\)\s*[\-_.\s]*|（\d{1,4}）\s*[\-_.\s]*|【\d{1,4}】\s*[\-_.\s]*|\[\d{1,4}\]\s*[\-_.\s]*|\d{1,4}\s*[\-_.、\s]+)"
)

TRAILING_KEY_RE = re.compile(
    r"[\s_\-]*(?:[\(（\[【]\s*(?:(?:[升降#b♯♭]?[A-Ga-g]|[A-Ga-g][#b♯♭]?)\s*[大小]调|1\s*=\s*[#b♯♭]?[A-Ga-g][#b♯♭]?)\s*[\)）\]】]|(?:[升降#b♯♭]?[A-Ga-g]|[A-Ga-g][#b♯♭]?)\s*[大小]调|1\s*=\s*[#b♯♭]?[A-Ga-g][#b♯♭]?)$"
)

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
PURE_SYMBOLS_RE = re.compile(r"^[\d\s\-–—_.,:;!?()（）\[\]【】·/\\|#b♯♭&=+*]+$")
IGNORED_BASENAMES = {"thumbs.db", "desktop.ini"}

JUNK_METADATA_TOKENS = (
    "untitled",
    "microsoft word",
    "wps",
    "musescore",
    "sibelius",
    "finale",
    "overture",
    "adobe",
    "pdfcreator",
    "camscanner",
    "扫描全能王",
)

MAX_SKIPPED_MESSAGES = 40


@dataclass
class BatchRawFile:
    rel_path: str
    file_path: Path
    size_bytes: int
    kind: str  # "pdf" | "align"


@dataclass
class PairedBatchEntry:
    item_id: str
    rel_path: str
    pdf_path: Path
    pdf_size_bytes: int
    align_path: Path | None
    align_rel_path: str | None


def natural_sort_key(text: str) -> list[Any]:
    """Split text into lowercase string and int chunks so '2' sorts before '10'."""
    parts = re.split(r"(\d+)", (text or "").lower())
    return [int(p) if p.isdigit() else p for p in parts]


def _append_skipped(skipped: list[str], msg: str) -> None:
    if len(skipped) < MAX_SKIPPED_MESSAGES:
        skipped.append(msg)
    elif len(skipped) == MAX_SKIPPED_MESSAGES:
        skipped.append("...其余被跳过的文件已省略")


def decode_zip_filename(info: zipfile.ZipInfo) -> str:
    """Decode ZIP entry filename supporting UTF-8 flag and legacy Windows GBK/GB18030."""
    if info.flag_bits & 0x800:
        return info.filename
    raw_name = info.filename
    try:
        raw_bytes = raw_name.encode("cp437")
    except UnicodeEncodeError:
        return raw_name
    for enc in ("utf-8", "gb18030"):
        try:
            return raw_bytes.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw_name


def normalize_rel_path(rel_path: str) -> str:
    """Normalize slash separators and trim leading './'."""
    cleaned = (rel_path or "").replace("\\", "/").strip()
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def is_ignored_entry(rel_path: str) -> bool:
    """Reject directory entries, traversal paths, macOS metadata, and hidden files."""
    if not rel_path:
        return True
    normalized = rel_path.replace("\\", "/")
    if not normalized or normalized.endswith("/") or normalized.startswith("/"):
        return True
    # Windows drive path e.g. C:/foo.pdf
    if re.match(r"^[A-Za-z]:/", normalized):
        return True
    parts = [p for p in normalized.split("/") if p]
    if not parts:
        return True
    if any(p == ".." or p == "__MACOSX" for p in parts):
        return True
    base = parts[-1]
    if base.startswith(".") or base.lower() in IGNORED_BASENAMES:
        return True
    return False


def normalize_stem_for_pairing(filename: str) -> str:
    return unicodedata.normalize("NFC", Path(filename).stem).strip().lower()


def normalize_title_for_dedup(title: str) -> str:
    normalized = unicodedata.normalize("NFC", title or "")
    return re.sub(r"[\s_\-·.,，。！？()（）\[\]【】《》]+", "", normalized).lower()


def clean_metadata_value(val: str) -> str:
    clean = re.sub(r"\s+", " ", (val or "")).strip()
    if not clean:
        return ""
    lower = clean.lower()
    if any(token in lower for token in JUNK_METADATA_TOKENS):
        return ""
    if PURE_SYMBOLS_RE.match(clean):
        return ""
    return clean


def _has_meaningful_chars(text: str) -> bool:
    clean = text.strip()
    if not clean:
        return False
    if CJK_RE.search(clean):
        return True
    return len(clean) >= 2


def parse_filename_metadata(rel_path: str) -> dict[str, Any]:
    """Extract cleaned title, key signature, folder tags, and generic-name flag from rel_path."""
    norm = normalize_rel_path(rel_path)
    parts = [p.strip() for p in norm.split("/") if p.strip()]
    folder_tags: list[str] = []
    if len(parts) > 1:
        for seg in parts[:-1]:
            if seg and seg != "." and seg not in folder_tags:
                folder_tags.append(seg)

    filename = parts[-1] if parts else ""
    raw_stem = unicodedata.normalize("NFC", Path(filename).stem).strip()
    key_sig = extract_key_signature(raw_stem)

    is_generic = bool(GENERIC_NAME_RE.match(raw_stem))
    cleaned = raw_stem

    if not is_generic:
        stripped_idx = LEADING_INDEX_RE.sub("", cleaned, count=1).strip()
        if stripped_idx != cleaned and _has_meaningful_chars(stripped_idx):
            cleaned = stripped_idx

        stripped_key = TRAILING_KEY_RE.sub("", cleaned, count=1).strip(" _-·")
        if stripped_key != cleaned and _has_meaningful_chars(stripped_key):
            cleaned = stripped_key

    return {
        "title": cleaned.strip(),
        "raw_stem": raw_stem,
        "key_signature": key_sig,
        "folder_tags": folder_tags,
        "is_generic_name": is_generic,
    }


def resolve_item_metadata(filename_meta: dict[str, Any], pdf_info: dict[str, Any] | None) -> dict[str, Any]:
    """Combine filename heuristics with page-1 PDF text/metadata inspection."""
    pdf_text_title = clean_metadata_value(str((pdf_info or {}).get("pdf_text_title") or ""))
    pdf_meta_title = clean_metadata_value(str((pdf_info or {}).get("pdf_meta_title") or ""))
    pdf_meta_author = clean_metadata_value(str((pdf_info or {}).get("pdf_meta_author") or ""))
    pdf_key = str((pdf_info or {}).get("key_signature") or "").strip()
    text_chars = int((pdf_info or {}).get("text_chars") or 0)

    detected_pdf_title = pdf_text_title or pdf_meta_title
    fname_title = str(filename_meta.get("title") or "").strip()
    raw_stem = str(filename_meta.get("raw_stem") or "").strip()
    is_generic = bool(filename_meta.get("is_generic_name"))

    if is_generic and pdf_text_title:
        title, title_source = pdf_text_title, "pdf_text"
    elif is_generic and pdf_meta_title:
        title, title_source = pdf_meta_title, "pdf_meta"
    elif fname_title:
        title, title_source = fname_title, "filename"
    elif pdf_text_title:
        title, title_source = pdf_text_title, "pdf_text"
    elif pdf_meta_title:
        title, title_source = pdf_meta_title, "pdf_meta"
    else:
        title, title_source = (raw_stem or "未命名乐谱"), "filename"

    fname_key = str(filename_meta.get("key_signature") or "").strip()
    key_signature = fname_key or pdf_key

    note_parts: list[str] = []
    if title_source == "pdf_text":
        note_parts.append("首页文本识别曲名")
    elif title_source == "pdf_meta":
        note_parts.append("PDF元数据识别曲名")
    elif text_chars == 0:
        note_parts.append("按文件名识别（扫描图页）")
    else:
        note_parts.append("按文件名识别")

    if pdf_key and not fname_key:
        note_parts.append(f"首页识别调号 {pdf_key}")
    elif fname_key:
        note_parts.append(f"文件名含调号 {fname_key}")

    if detected_pdf_title and title_source == "filename" and normalize_title_for_dedup(detected_pdf_title) != normalize_title_for_dedup(title):
        note_parts.append("可一键换用首页曲名")

    return {
        "title": title[:200],
        "detected_pdf_title": detected_pdf_title[:200],
        "title_source": title_source,
        "composer": pdf_meta_author[:160],
        "key_signature": key_signature[:32],
        "recognition_note": " · ".join(note_parts),
    }


def _parent_dir_key(rel_path: str) -> str:
    norm = normalize_rel_path(rel_path)
    if "/" not in norm:
        return ""
    return norm.rsplit("/", 1)[0].strip().lower()


def pair_files_by_directory_and_stem(
    entries: list[BatchRawFile],
) -> tuple[list[PairedBatchEntry], list[str]]:
    """Pair PDF files with same-directory, same-stem alignment files."""
    sorted_entries = sorted(entries, key=lambda e: natural_sort_key(normalize_rel_path(e.rel_path)))
    align_lookup: dict[tuple[str, str], BatchRawFile] = {}
    all_aligns: list[BatchRawFile] = []

    for entry in sorted_entries:
        if entry.kind != "align":
            continue
        all_aligns.append(entry)
        key = (_parent_dir_key(entry.rel_path), normalize_stem_for_pairing(entry.rel_path))
        ext = Path(entry.rel_path).suffix.lower()
        prio = ALIGN_PRIORITY.get(ext, 99)
        existing = align_lookup.get(key)
        if existing is None or prio < ALIGN_PRIORITY.get(Path(existing.rel_path).suffix.lower(), 99):
            align_lookup[key] = entry

    paired: list[PairedBatchEntry] = []
    consumed_align_paths: set[str] = set()
    idx = 1

    for entry in sorted_entries:
        if entry.kind != "pdf":
            continue
        key = (_parent_dir_key(entry.rel_path), normalize_stem_for_pairing(entry.rel_path))
        matched_align = align_lookup.get(key)
        if matched_align is not None:
            consumed_align_paths.add(matched_align.rel_path)
        paired.append(
            PairedBatchEntry(
                item_id=f"b{idx}",
                rel_path=normalize_rel_path(entry.rel_path),
                pdf_path=entry.file_path,
                pdf_size_bytes=entry.size_bytes,
                align_path=matched_align.file_path if matched_align else None,
                align_rel_path=normalize_rel_path(matched_align.rel_path) if matched_align else None,
            )
        )
        idx += 1

    skipped: list[str] = []
    for align_entry in all_aligns:
        if align_entry.rel_path not in consumed_align_paths:
            _append_skipped(skipped, f"未找到同名 PDF，已跳过对齐轨: {normalize_rel_path(align_entry.rel_path)}")

    return paired, skipped


def has_pdf_magic(path: Path) -> bool:
    """Verify PDF magic bytes within the first 1024 bytes."""
    try:
        with path.open("rb") as fh:
            head = fh.read(1024)
        return b"%PDF-" in head
    except OSError:
        return False


def extract_zip_to_dir(
    zip_path: Path,
    dest_dir: Path,
    max_total_bytes: int,
    max_files: int,
) -> tuple[list[BatchRawFile], list[str]]:
    """Safely extract supported PDF/alignment files from a ZIP archive into dest_dir."""
    if not zipfile.is_zipfile(zip_path):
        raise ValueError("文件不是有效的 ZIP 压缩包")

    dest_dir.mkdir(parents=True, exist_ok=True)
    extracted: list[BatchRawFile] = []
    skipped: list[str] = []
    total_bytes = 0
    file_counter = 0

    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            decoded_name = decode_zip_filename(info)
            if is_ignored_entry(decoded_name):
                continue

            norm_rel = normalize_rel_path(decoded_name)
            ext = Path(norm_rel).suffix.lower()
            if ext == ".pdf":
                kind = "pdf"
            elif ext in ALIGN_EXTENSIONS:
                kind = "align"
            else:
                _append_skipped(skipped, f"不支持的文件格式，已跳过: {norm_rel}")
                continue

            if file_counter >= max_files:
                _append_skipped(skipped, f"已达到单批上限 {max_files} 个文件，后续条目已跳过")
                break

            file_counter += 1
            safe_out = dest_dir / f"{file_counter:04d}{ext}"
            written = 0
            try:
                with zf.open(info, "r") as src_fh, safe_out.open("wb") as out_fh:
                    while True:
                        chunk = src_fh.read(65536)
                        if not chunk:
                            break
                        written += len(chunk)
                        total_bytes += len(chunk)
                        if total_bytes > max_total_bytes:
                            raise ValueError(
                                f"ZIP 解压后总体积超过限制（最大 {max_total_bytes // (1024 * 1024)} MB）"
                            )
                        out_fh.write(chunk)
            except ValueError:
                safe_out.unlink(missing_ok=True)
                raise
            except Exception as exc:
                safe_out.unlink(missing_ok=True)
                _append_skipped(skipped, f"解压失败，已跳过: {norm_rel} ({exc})")
                continue

            if kind == "pdf" and not has_pdf_magic(safe_out):
                safe_out.unlink(missing_ok=True)
                _append_skipped(skipped, f"无效 PDF 文件头，已跳过: {norm_rel}")
                continue

            extracted.append(
                BatchRawFile(
                    rel_path=norm_rel,
                    file_path=safe_out,
                    size_bytes=written,
                    kind=kind,
                )
            )

    return extracted, skipped


def _walk_batch_files(
    scan_root: Path,
    rel_base: Path,
    max_depth: int,
    max_files: int | None = None,
) -> tuple[list[BatchRawFile], list[str]]:
    found: list[BatchRawFile] = []
    skipped: list[str] = []
    root_depth = len(scan_root.parts)

    if not scan_root.exists():
        return found, skipped

    stack: list[Path] = [scan_root]
    while stack:
        current = stack.pop()
        cur_depth = len(current.parts) - root_depth
        try:
            entries = sorted(current.iterdir(), key=lambda p: natural_sort_key(p.name))
        except OSError:
            continue

        dirs_to_visit: list[Path] = []
        for entry in entries:
            name = entry.name
            if name.startswith(".") or name == "__MACOSX" or name.lower() in IGNORED_BASENAMES:
                continue
            if entry.is_symlink():
                continue
            if entry.is_dir():
                if cur_depth < max_depth:
                    dirs_to_visit.append(entry)
                continue
            if not entry.is_file():
                continue

            ext = entry.suffix.lower()
            rel_str = normalize_rel_path(str(entry.relative_to(rel_base)))
            if ext == ".pdf":
                kind = "pdf"
            elif ext in ALIGN_EXTENSIONS:
                kind = "align"
            else:
                if ext != ".zip":
                    _append_skipped(skipped, f"不支持的文件格式，已跳过: {rel_str}")
                continue

            if max_files is not None and len(found) >= max_files:
                _append_skipped(skipped, f"已达到单批上限 {max_files} 个文件，后续文件未扫描")
                return found, skipped

            if kind == "pdf" and not has_pdf_magic(entry):
                _append_skipped(skipped, f"无效 PDF 文件头，已跳过: {rel_str}")
                continue

            try:
                size_bytes = entry.stat().st_size
            except OSError:
                continue

            found.append(
                BatchRawFile(
                    rel_path=rel_str,
                    file_path=entry,
                    size_bytes=size_bytes,
                    kind=kind,
                )
            )

        # Reverse so natural sort order is preserved when popping
        for d in reversed(dirs_to_visit):
            stack.append(d)

    return found, skipped


def scan_server_batch_dir(
    root_dir: Path,
    subdir: str = "",
    max_files: int = 300,
    max_depth: int = 3,
) -> tuple[list[BatchRawFile], list[str]]:
    """Scan root_dir (or a validated relative subdir) for PDF and alignment files."""
    root_dir.mkdir(parents=True, exist_ok=True)
    root_resolved = root_dir.resolve()
    clean_sub = normalize_rel_path(subdir or "")
    if clean_sub:
        if clean_sub.startswith("/") or ".." in Path(clean_sub).parts:
            raise ValueError("无效的子目录路径")
        target = (root_resolved / clean_sub).resolve()
        if target != root_resolved and root_resolved not in target.parents:
            raise ValueError("子目录路径超出允许范围")
        if not target.is_dir():
            raise FileNotFoundError(f"未找到子目录: {clean_sub}")
    else:
        target = root_resolved

    return _walk_batch_files(target, rel_base=root_resolved, max_depth=max_depth, max_files=max_files)


def list_server_batch_directory(root_dir: Path, max_depth: int = 3) -> dict[str, Any]:
    """Summarize PDFs, alignment tracks, immediate subdirectories, and root ZIPs in batch_import_dir."""
    root_dir.mkdir(parents=True, exist_ok=True)
    root_resolved = root_dir.resolve()

    all_files, _skipped = _walk_batch_files(root_resolved, rel_base=root_resolved, max_depth=max_depth, max_files=None)
    total_pdf = sum(1 for f in all_files if f.kind == "pdf")
    total_align = sum(1 for f in all_files if f.kind == "align")
    root_pdf = sum(1 for f in all_files if f.kind == "pdf" and "/" not in f.rel_path)
    root_align = sum(1 for f in all_files if f.kind == "align" and "/" not in f.rel_path)

    subdirs: list[dict[str, Any]] = []
    zip_files: list[tuple[float, dict[str, Any]]] = []

    for entry in sorted(root_resolved.iterdir(), key=lambda p: natural_sort_key(p.name)):
        name = entry.name
        if name.startswith(".") or name == "__MACOSX" or name.lower() in IGNORED_BASENAMES:
            continue
        if entry.is_symlink():
            continue
        if entry.is_dir():
            sub_files, _ = _walk_batch_files(entry, rel_base=root_resolved, max_depth=max(0, max_depth - 1))
            pdf_count = sum(1 for f in sub_files if f.kind == "pdf")
            align_count = sum(1 for f in sub_files if f.kind == "align")
            total_bytes = sum(f.size_bytes for f in sub_files)
            try:
                stat = entry.stat()
                mod_iso = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
            except OSError:
                mod_iso = datetime.now(timezone.utc).isoformat()
            subdirs.append(
                {
                    "name": name,
                    "rel_path": name,
                    "pdf_count": pdf_count,
                    "align_count": align_count,
                    "total_bytes": total_bytes,
                    "modified_at": mod_iso,
                }
            )
        elif entry.is_file() and entry.suffix.lower() == ".zip":
            try:
                stat = entry.stat()
                mod_iso = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
                zip_files.append(
                    (
                        stat.st_mtime,
                        {
                            "filename": name,
                            "size_bytes": stat.st_size,
                            "modified_at": mod_iso,
                        },
                    )
                )
            except OSError:
                continue

    zip_files.sort(key=lambda pair: pair[0], reverse=True)
    return {
        "total_pdf_count": total_pdf,
        "total_align_count": total_align,
        "root_pdf_count": root_pdf,
        "root_align_count": root_align,
        "subdirs": subdirs,
        "zip_files": [z for _ts, z in zip_files],
    }
