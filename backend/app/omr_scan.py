"""Pure helper functions for filtering remaining unscanned OMR scores."""
from __future__ import annotations

from typing import Callable, Iterable, Protocol


class _ScoreLike(Protocol):
    id: int
    pdf_filename: str | None
    omr_status: str
    visibility: str


def select_unscanned_scores(
    scores: Iterable[_ScoreLike],
    *,
    scope: str = "all",
    library_score_ids: set[int] | None = None,
    include_failed: bool = True,
    active_job_score_ids: set[int] | None = None,
    pdf_exists: Callable[[str], bool] | None = None,
) -> tuple[list[_ScoreLike], list[tuple[int, str]]]:
    """Return `(to_queue, skipped)` sorted by `score.id` for one-click unscanned OMR scanning."""
    excluded = {"ready", "pending", "processing"}
    if not include_failed:
        excluded.add("failed")
    lib_ids = library_score_ids or set()
    active_ids = active_job_score_ids or set()

    to_queue: list[_ScoreLike] = []
    skipped: list[tuple[int, str]] = []

    for score in sorted(scores, key=lambda s: int(s.id)):
        if scope == "mine" and score.id not in lib_ids:
            continue
        if scope == "public" and score.visibility != "public":
            continue
        if not score.pdf_filename:
            continue
        if score.omr_status in excluded:
            continue
        if score.id in active_ids:
            skipped.append((score.id, "已在识别队列中"))
            continue
        if pdf_exists is not None and not pdf_exists(score.pdf_filename):
            skipped.append((score.id, "PDF 文件丢失"))
            continue
        to_queue.append(score)

    return to_queue, skipped
