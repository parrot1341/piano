"""External score & alignment-track importers (stdlib + lazy pypdf only)."""

from .http_client import (
    DownloadError,
    UnsafeURLError,
    detect_and_validate_align_bytes,
    extract_or_merge_pdf,
    fetch_bytes,
    get_configured_proxies,
    validate_external_url,
)
from .mutopia_importer import (
    MutopiaItem,
    fetch_mutopia_piece,
    is_mutopia_url,
    parse_mutopia_piece_html,
    parse_mutopia_search_html,
    search_mutopia,
)
from .source_registry import (
    find_duplicate,
    make_mutopia_key,
    make_url_key,
    record_source,
    remove_by_score_id,
)

__all__ = [
    "DownloadError",
    "UnsafeURLError",
    "MutopiaItem",
    "detect_and_validate_align_bytes",
    "extract_or_merge_pdf",
    "fetch_bytes",
    "fetch_mutopia_piece",
    "find_duplicate",
    "get_configured_proxies",
    "is_mutopia_url",
    "make_mutopia_key",
    "make_url_key",
    "parse_mutopia_piece_html",
    "parse_mutopia_search_html",
    "record_source",
    "remove_by_score_id",
    "search_mutopia",
    "validate_external_url",
]
