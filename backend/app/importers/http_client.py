"""Hardened HTTP client and magic-byte validators for external score imports."""
from __future__ import annotations

import io
import ipaddress
import json
import os
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

from ..align_builder import _natural_sort_key
from ..config import settings

USER_AGENT = "PianoStudio/1.0 (+https://github.com/parrot1341/piano)"
MAX_REDIRECTS = 5
STREAM_CHUNK_SIZE = 65536
_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")


class UnsafeURLError(ValueError):
    """Raised when an external URL violates SSRF safety rules."""


class DownloadError(ValueError):
    """Raised when downloading an external resource fails or exceeds limits."""


def _is_forbidden_ip(ip_str: str) -> bool:
    ip = ipaddress.ip_address(ip_str)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return True
    if isinstance(ip, ipaddress.IPv4Address) and ip in _CGNAT_NET:
        return True
    return False


def get_configured_proxies() -> dict[str, str]:
    """Read optional HTTP/HTTPS proxy URLs from settings or process environment."""
    proxies: dict[str, str] = {}
    http_proxy = (
        settings.http_proxy
        or os.environ.get("HTTP_PROXY")
        or os.environ.get("http_proxy")
        or ""
    ).strip()
    https_proxy = (
        settings.https_proxy
        or os.environ.get("HTTPS_PROXY")
        or os.environ.get("https_proxy")
        or ""
    ).strip()
    if http_proxy:
        proxies["http"] = http_proxy
    if https_proxy:
        proxies["https"] = https_proxy
    return proxies


def validate_external_url(url: str, *, resolve_dns: bool = True) -> str:
    """Validate that url is an http/https public external URL safe from SSRF."""
    clean = (url or "").strip()
    if not clean:
        raise UnsafeURLError("URL 不能为空")

    parsed = urllib.parse.urlsplit(clean)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise UnsafeURLError("仅支持 http 或 https 协议的外部链接")

    if parsed.username or parsed.password:
        raise UnsafeURLError("URL 不允许包含用户名或密码信息")

    host = (parsed.hostname or "").strip().rstrip(".").lower()
    if not host:
        raise UnsafeURLError("URL 缺少有效域名或 IP")

    if (
        host == "localhost"
        or host.endswith(".localhost")
        or host.endswith(".local")
        or host.endswith(".internal")
    ):
        raise UnsafeURLError(f"出于安全限制，不允许访问内网主机: {host}")

    # Direct IP literal check
    is_ip_literal = False
    try:
        ipaddress.ip_address(host)
        is_ip_literal = True
    except ValueError:
        pass

    if is_ip_literal:
        if _is_forbidden_ip(host):
            raise UnsafeURLError(f"出于安全限制，不允许访问私网/保留地址: {host}")
        return clean

    if resolve_dns and not get_configured_proxies():
        port = parsed.port or (443 if scheme == "https" else 80)
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except socket.gaierror as exc:
            raise DownloadError(
                f"无法解析域名 {host}，请检查 NAS 网络或配置 HTTP_PROXY / HTTPS_PROXY"
            ) from exc

        if not infos:
            raise DownloadError(f"无法解析域名 {host}")
        for info in infos:
            addr = info[4][0]
            if _is_forbidden_ip(addr):
                raise UnsafeURLError(
                    f"域名 {host} 解析到了内网或保留地址 ({addr})，已拦截"
                )

    return clean


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, max_redirects: int = MAX_REDIRECTS) -> None:
        super().__init__()
        self.max_redirects = max_redirects
        self.redirect_count = 0

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self.redirect_count += 1
        if self.redirect_count > self.max_redirects:
            raise DownloadError(f"重定向次数过多（超过 {self.max_redirects} 次）")
        target = urllib.parse.urljoin(req.full_url, newurl)
        validate_external_url(target, resolve_dns=True)
        return super().redirect_request(req, fp, code, msg, headers, target)


def _proxy_hint() -> str:
    if get_configured_proxies():
        return "（已启用代理，请检查代理是否可达）"
    return "（若 NAS 无法直连海外站点，可在 .env 中配置 HTTP_PROXY / HTTPS_PROXY）"


def fetch_bytes(
    url: str,
    *,
    max_bytes: int,
    timeout: int | None = None,
) -> tuple[bytes, str, str]:
    """Download an external resource with SSRF validation, streaming limits, and 1 retry."""
    clean_url = validate_external_url(url, resolve_dns=True)
    eff_timeout = timeout if timeout is not None else settings.external_timeout_sec
    proxies = get_configured_proxies()

    last_error: Exception | None = None
    for attempt in range(2):
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler(proxies) if proxies else urllib.request.ProxyHandler({}),
            _SafeRedirectHandler(MAX_REDIRECTS),
        )
        req = urllib.request.Request(
            clean_url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "*/*",
            },
        )
        try:
            with opener.open(req, timeout=eff_timeout) as resp:
                content_len_raw = resp.headers.get("Content-Length")
                if content_len_raw:
                    try:
                        content_len = int(content_len_raw.strip())
                    except ValueError:
                        content_len = 0
                    if content_len > max_bytes:
                        limit_mb = max_bytes / (1024 * 1024)
                        raise DownloadError(
                            f"远端文件体积超过限制（最大 {limit_mb:.0f} MB）"
                        )

                buf = bytearray()
                while True:
                    chunk = resp.read(STREAM_CHUNK_SIZE)
                    if not chunk:
                        break
                    buf.extend(chunk)
                    if len(buf) > max_bytes:
                        limit_mb = max_bytes / (1024 * 1024)
                        raise DownloadError(
                            f"下载内容超过大小限制（最大 {limit_mb:.0f} MB）"
                        )

                final_url = resp.geturl() or clean_url
                content_type = resp.headers.get_content_type() or ""
                return bytes(buf), final_url, content_type
        except (UnsafeURLError, DownloadError):
            raise
        except urllib.error.HTTPError as exc:
            last_error = exc
            if exc.code in (500, 502, 503, 504) and attempt == 0:
                time.sleep(0.5)
                continue
            raise DownloadError(
                f"远端服务器返回错误 HTTP {exc.code}（{exc.reason}）"
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = exc
            if attempt == 0:
                time.sleep(0.5)
                continue
            raise DownloadError(
                f"外部下载失败：{exc} {_proxy_hint()}"
            ) from exc

    raise DownloadError(f"外部下载失败：{last_error} {_proxy_hint()}")


def extract_or_merge_pdf(data: bytes, url_hint: str = "") -> bytes:
    """Validate raw PDF bytes, or extract/merge .pdf entries from a ZIP archive."""
    if not data:
        raise ValueError("下载的 PDF 文件为空")

    if data[:4] == b"PK\x03\x04":
        try:
            zf = zipfile.ZipFile(io.BytesIO(data), "r")
        except zipfile.BadZipFile as exc:
            raise ValueError(f"PDF 压缩包损坏: {exc}") from exc

        with zf:
            pdf_members = [
                info
                for info in zf.infolist()
                if not info.is_dir()
                and "__MACOSX/" not in info.filename
                and info.filename.lower().endswith(".pdf")
            ]
            if not pdf_members:
                raise ValueError("压缩包内未找到 PDF 文件")

            total_uncompressed = sum(m.file_size for m in pdf_members)
            if total_uncompressed > settings.max_pdf_bytes * 2:
                raise ValueError("PDF 压缩包解压体积过大")

            pdf_members.sort(key=lambda m: _natural_sort_key(os.path.basename(m.filename)))

            if len(pdf_members) == 1:
                raw_pdf = zf.read(pdf_members[0].filename)
                if b"%PDF-" not in raw_pdf[:1024]:
                    raise ValueError("压缩包内的 PDF 文件格式无效")
                return raw_pdf

            # Lazy import so host unit tests without pypdf can still import this module
            from pypdf import PdfReader, PdfWriter

            writer = PdfWriter()
            for info in pdf_members:
                part = zf.read(info.filename)
                if b"%PDF-" not in part[:1024]:
                    raise ValueError(f"压缩包内的文件 {info.filename} 不是有效 PDF")
                reader = PdfReader(io.BytesIO(part))
                for page in reader.pages:
                    writer.add_page(page)

            out = io.BytesIO()
            writer.write(out)
            merged = out.getvalue()
            if b"%PDF-" not in merged[:1024]:
                raise ValueError("合并后的 PDF 输出无效")
            return merged

    if b"%PDF-" not in data[:1024]:
        hint = f"（来源: {url_hint}）" if url_hint else ""
        raise ValueError(
            f"下载内容不是有效的 PDF 文件，可能返回了 HTML 页面或防盗链拦截{hint}"
        )
    return data


def detect_and_validate_align_bytes(
    data: bytes, filename_hint: str = ""
) -> tuple[str, bytes]:
    """Detect and validate downloaded alignment bytes, returning (ext, normalized_bytes)."""
    if not data:
        raise ValueError("下载的对齐文件为空")

    if data[:4] == b"MThd":
        return ".mid", data

    if data[:4] == b"PK\x03\x04":
        try:
            zf = zipfile.ZipFile(io.BytesIO(data), "r")
        except zipfile.BadZipFile as exc:
            raise ValueError(f"对齐压缩包损坏: {exc}") from exc

        with zf:
            names = [info.filename for info in zf.infolist() if not info.is_dir()]
            xml_candidates = [
                n
                for n in names
                if "__MACOSX/" not in n
                and not n.upper().startswith("META-INF/")
                and n.lower().endswith((".musicxml", ".xml"))
            ]
            if "META-INF/container.xml" in names or xml_candidates:
                return ".mxl", data

            mid_members = [
                info
                for info in zf.infolist()
                if not info.is_dir()
                and "__MACOSX/" not in info.filename
                and info.filename.lower().endswith((".mid", ".midi"))
            ]
            if not mid_members:
                raise ValueError("压缩包内未找到有效的 MIDI 或 MusicXML 文件")

            mid_members.sort(key=lambda m: _natural_sort_key(os.path.basename(m.filename)))
            if len(mid_members) == 1:
                raw_mid = zf.read(mid_members[0].filename)
                if raw_mid[:4] != b"MThd":
                    raise ValueError("压缩包内的 MIDI 文件头无效（缺少 MThd）")
                return ".mid", raw_mid

            # Validate header of each MIDI entry inside multi-movement archive
            for info in mid_members:
                sample = zf.read(info.filename)[:4]
                if sample != b"MThd":
                    raise ValueError(f"压缩包内的 {info.filename} 不是有效 MIDI 文件")
            return ".zip", data

    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = ""

    if text:
        stripped = text.lstrip()
        if stripped.startswith("{"):
            try:
                obj = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise ValueError(f"JSON 对齐文件格式错误: {exc}") from exc
            if not isinstance(obj, dict) or not isinstance(obj.get("chroma_frames"), list) or len(obj["chroma_frames"]) == 0:
                raise ValueError("JSON 对齐文件缺少有效的 chroma_frames 数组")
            return ".json", data

        head = stripped[:4096].lower()
        if "<score-partwise" in head or "<score-timewise" in head:
            return ".musicxml", data

    hint = f"（{filename_hint}）" if filename_hint else ""
    raise ValueError(
        f"下载内容不是有效的 MIDI / MusicXML / MXL / JSON 对齐文件{hint}"
    )
