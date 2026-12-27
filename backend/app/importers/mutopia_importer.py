"""Mutopia Project public-domain piano score search and paired asset parser."""
from __future__ import annotations

import html
import re
import urllib.parse
from dataclasses import dataclass

from .http_client import fetch_bytes

MUTOPIA_BASE_CGI = "https://www.mutopiaproject.org/cgibin/"
ALLOWED_MUTOPIA_HOSTS = {"www.mutopiaproject.org", "mutopiaproject.org"}
MAX_HTML_BYTES = 2 * 1024 * 1024


@dataclass
class MutopiaItem:
    external_id: str
    title: str
    composer: str
    opus: str
    instrument: str
    style: str
    pdf_url: str
    align_url: str | None
    align_kind: str  # "midi" | "midi_zip" | "none"
    info_url: str


def is_mutopia_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit((url or "").strip())
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    host = (parsed.hostname or "").strip().rstrip(".").lower()
    return host in ALLOWED_MUTOPIA_HOSTS


def _clean_text(raw_html: str) -> str:
    text = re.sub(r"<[^>]+>", " ", raw_html)
    text = html.unescape(text)
    text = text.replace("\xa0", " ")
    return re.sub(r"\s+", " ", text).strip()


def _extract_links(fragment: str) -> list[str]:
    urls: list[str] = []
    for raw in re.findall(r'href=["\']([^"\']+)["\']', fragment, flags=re.IGNORECASE):
        resolved = urllib.parse.urljoin(MUTOPIA_BASE_CGI, html.unescape(raw.strip()))
        urls.append(resolved)
    return urls


def _pick_pdf_url(links: list[str]) -> str:
    lower_pairs = [(u, urllib.parse.urlsplit(u).path.lower()) for u in links]
    for predicate in (
        lambda p: p.endswith("-a4.pdf"),
        lambda p: p.endswith("-let.pdf"),
        lambda p: p.endswith(".pdf"),
        lambda p: p.endswith("-a4-pdfs.zip"),
        lambda p: p.endswith("-let-pdfs.zip"),
    ):
        for orig, path in lower_pairs:
            if predicate(path):
                return orig
    return ""


def _pick_align_url(links: list[str]) -> tuple[str | None, str]:
    lower_pairs = [(u, urllib.parse.urlsplit(u).path.lower()) for u in links]
    for orig, path in lower_pairs:
        if path.endswith((".mid", ".midi")):
            return orig, "midi"
    for orig, path in lower_pairs:
        if path.endswith("-mids.zip"):
            return orig, "midi_zip"
    return None, "none"


def parse_mutopia_search_html(html_text: str) -> list[MutopiaItem]:
    """Parse Mutopia make-table.cgi HTML into structured piano score candidates."""
    tables = re.findall(
        r'<table[^>]*class="[^"]*result-table[^"]*"[^>]*>(.*?)</table>',
        html_text or "",
        flags=re.IGNORECASE | re.DOTALL,
    )
    items: list[MutopiaItem] = []
    for table_html in tables:
        tds = re.findall(
            r"<td[^>]*>(.*?)</td>",
            table_html,
            flags=re.IGNORECASE | re.DOTALL,
        )
        if len(tds) < 7:
            continue

        links = _extract_links(table_html)
        external_id = ""
        info_url = ""
        for link in links:
            m = re.search(r"piece-info\.cgi\?id=(\d+)", link, flags=re.IGNORECASE)
            if m:
                external_id = m.group(1)
                info_url = link
                break

        pdf_url = _pick_pdf_url(links)
        if not external_id or not pdf_url:
            continue

        title = _clean_text(tds[0])
        composer = re.sub(r"^by\s+", "", _clean_text(tds[1]), flags=re.IGNORECASE).strip()
        opus = _clean_text(tds[2])
        instrument = re.sub(r"^for\s+", "", _clean_text(tds[4]), flags=re.IGNORECASE).strip()
        style = _clean_text(tds[6])
        align_url, align_kind = _pick_align_url(links)

        items.append(
            MutopiaItem(
                external_id=external_id,
                title=title or f"Mutopia #{external_id}",
                composer=composer,
                opus=opus,
                instrument=instrument,
                style=style,
                pdf_url=pdf_url,
                align_url=align_url,
                align_kind=align_kind,
                info_url=info_url or f"{MUTOPIA_BASE_CGI}piece-info.cgi?id={external_id}",
            )
        )
    return items


def parse_mutopia_piece_html(piece_id: str, html_text: str) -> MutopiaItem:
    """Parse Mutopia piece-info.cgi?id=... HTML into a paired MutopiaItem."""
    clean_id = (piece_id or "").strip()
    if not clean_id.isdigit():
        raise ValueError("无效的 Mutopia 乐谱 ID")

    h2_match = re.search(r"<h2[^>]*>(.*?)</h2>", html_text or "", flags=re.IGNORECASE | re.DOTALL)
    h4_match = re.search(r"<h4[^>]*>(.*?)</h4>", html_text or "", flags=re.IGNORECASE | re.DOTALL)
    title = _clean_text(h2_match.group(1)) if h2_match else f"Mutopia #{clean_id}"
    composer = (
        re.sub(r"^by\s+", "", _clean_text(h4_match.group(1)), flags=re.IGNORECASE).strip()
        if h4_match
        else ""
    )

    tds = re.findall(r"<td[^>]*>(.*?)</td>", html_text or "", flags=re.IGNORECASE | re.DOTALL)
    instrument = ""
    style = ""
    opus = ""
    for td in tds:
        text = _clean_text(td)
        lower = text.lower()
        if lower.startswith("instrument(s):"):
            instrument = text.split(":", 1)[1].strip()
        elif lower.startswith("style:"):
            style = text.split(":", 1)[1].strip()
        elif lower.startswith("opus:"):
            opus = text.split(":", 1)[1].strip()

    links = _extract_links(html_text or "")
    pdf_url = _pick_pdf_url(links)
    if not pdf_url:
        raise ValueError(f"未在 Mutopia #{clean_id} 页面中找到可用的 PDF 链接")
    align_url, align_kind = _pick_align_url(links)

    return MutopiaItem(
        external_id=clean_id,
        title=title or f"Mutopia #{clean_id}",
        composer=composer,
        opus=opus,
        instrument=instrument,
        style=style,
        pdf_url=pdf_url,
        align_url=align_url,
        align_kind=align_kind,
        info_url=f"{MUTOPIA_BASE_CGI}piece-info.cgi?id={clean_id}",
    )


def search_mutopia(
    query: str,
    *,
    limit: int = 15,
    instrument: str = "Piano",
) -> list[MutopiaItem]:
    """Search Mutopia Project public-domain catalog (up to 2 pages of 10 results)."""
    capped_limit = max(1, min(30, int(limit)))
    q = (query or "").strip()
    if not q:
        return []

    seen: set[str] = set()
    results: list[MutopiaItem] = []

    for startat in (0, 10):
        params: dict[str, str] = {
            "searchingfor": q,
            "Instrument": instrument,
            "preview": "",
        }
        if startat > 0:
            params["startat"] = str(startat)
        url = f"{MUTOPIA_BASE_CGI}make-table.cgi?{urllib.parse.urlencode(params)}"
        raw, _final_url, _ctype = fetch_bytes(url, max_bytes=MAX_HTML_BYTES)
        page_text = raw.decode("utf-8", errors="replace")
        page_items = parse_mutopia_search_html(page_text)

        for item in page_items:
            if item.external_id in seen:
                continue
            seen.add(item.external_id)
            results.append(item)
            if len(results) >= capped_limit:
                return results

        if len(page_items) < 10 or len(results) >= capped_limit:
            break

    return results


def fetch_mutopia_piece(piece_id: str) -> MutopiaItem:
    """Fetch and parse metadata + download links for a specific Mutopia piece ID."""
    clean_id = (piece_id or "").strip()
    if not clean_id.isdigit():
        raise ValueError("Mutopia 乐谱 ID 必须为纯数字")
    url = f"{MUTOPIA_BASE_CGI}piece-info.cgi?id={clean_id}"
    raw, _final_url, _ctype = fetch_bytes(url, max_bytes=MAX_HTML_BYTES)
    page_text = raw.decode("utf-8", errors="replace")
    return parse_mutopia_piece_html(clean_id, page_text)
