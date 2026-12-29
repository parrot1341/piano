"""
Optional external multimodal VLM fallback for degraded OMR rows/measures.

Pure stdlib implementation (zero extra PyPI dependencies). Sends an unmasked
score image/crop (keeping Jianpu digits, 8va marks, and key label) to an
OpenAI-compatible `/chat/completions` vision API, asks for lightweight
structured JSON (NOT fragile raw MusicXML), validates the output strictly,
and patches ONLY the degraded measure frames inside `score_{id}.align.json`.
"""
from __future__ import annotations

import base64
import json
import math
import os
import re
import urllib.request
from pathlib import Path
from typing import Any

# Major scale semitone offsets relative to tonic for Jianpu 1..7
_JIANPU_SEMITONES = {
    "1": 0,
    "2": 2,
    "3": 4,
    "4": 5,
    "5": 7,
    "6": 9,
    "7": 11,
}

# Key signature tonic pitch class (0=C..11=B)
_NOTE_TO_PC = {
    "C": 0,
    "C#": 1,
    "DB": 1,
    "D": 2,
    "D#": 3,
    "EB": 3,
    "E": 4,
    "FB": 4,
    "E#": 5,
    "F": 5,
    "F#": 6,
    "GB": 6,
    "G": 7,
    "G#": 8,
    "AB": 8,
    "A": 9,
    "A#": 10,
    "BB": 10,
    "B": 11,
    "CB": 11,
    "B#": 0,
}


def is_vlm_configured(
    enabled: bool,
    api_url: str | None,
    api_key: str | None,
) -> bool:
    return bool(enabled and (api_url or "").strip() and (api_key or "").strip())


def parse_key_tonic_pc(key_label: str | None) -> int:
    """Parse key signatures like 'C', '1=C', 'F', 'Bb', 'G major', '1=D' into pitch class 0..11."""
    if not key_label:
        return 0
    s = str(key_label).strip().replace("♭", "b").replace("♯", "#")
    m = re.search(r"([A-Ga-g][#b]?)", s)
    if not m:
        return 0
    token = m.group(1)
    norm = token[0].upper() + (token[1].upper() if len(token) > 1 else "")
    return _NOTE_TO_PC.get(norm, 0)


def token_to_pitch_class(token: str, key_tonic_pc: int = 0, octave_shift: int = 0) -> int | None:
    """
    Convert a Jianpu digit token (e.g. '1', '#4', 'b7', '5.', '_3') or a Western
    note name (e.g. 'C4', 'G', 'F#5', 'Bb3') into pitch class 0..11 (None for rest '0'/'R').
    `octave_shift` does not change pitch class modulo 12, kept for API clarity.
    """
    _ = octave_shift
    raw = str(token or "").strip().replace("♭", "b").replace("♯", "#")
    if not raw or raw in ("0", "r", "R", "-", "rest"):
        return None

    # Jianpu format: optional accidental (#/b), digit 1..7, optional octave dots (./,/′/')
    m_jp = re.fullmatch(r"([#b]?)([1-7])[.,'′_]*", raw)
    if m_jp:
        acc, digit = m_jp.group(1), m_jp.group(2)
        semi = _JIANPU_SEMITONES[digit]
        if acc == "#":
            semi += 1
        elif acc == "b":
            semi -= 1
        return (key_tonic_pc + semi) % 12

    # Western note name: C, C#, Db, G4, F#5, Bb3
    m_note = re.fullmatch(r"([A-Ga-g])([#b]?)(-?\d?)", raw)
    if m_note:
        name = m_note.group(1).upper()
        acc = m_note.group(2).upper()
        return _NOTE_TO_PC.get(name + acc)

    return None


def _l2_normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 1e-8:
        return [0.0] * 12
    return [round(v / norm, 4) for v in vec]


def extract_json_object(text: str) -> dict[str, Any]:
    """Extract and parse a JSON object from raw model output (tolerating markdown code fences)."""
    raw = (text or "").strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw, flags=re.IGNORECASE)
        raw = re.sub(r"\s*```$", "", raw)
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end > start:
        parsed = json.loads(raw[start : end + 1])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("VLM 返回内容不包含有效 JSON 对象")


def parse_vlm_measure_events(payload: dict[str, Any]) -> dict[int, list[dict[str, Any]]]:
    """
    Validate VLM JSON payload and convert into `{measure_number: [event, ...]}`.

    Expected JSON shape:
    {
      "key": "1=C",
      "octave_shift": 0,
      "measures": [
        {
          "measure": 11,
          "beats": [
            {"beat": 1.0, "notes": ["5", "3"], "weight": 1.0},
            {"beat": 2.0, "notes": ["1"], "weight": 1.0}
          ]
        }
      ]
    }
    """
    key_tonic = parse_key_tonic_pc(payload.get("key"))
    global_oct = int(payload.get("octave_shift") or 0)
    raw_measures = payload.get("measures")
    if not isinstance(raw_measures, list):
        return {}

    result: dict[int, list[dict[str, Any]]] = {}
    for m_item in raw_measures:
        if not isinstance(m_item, dict):
            continue
        try:
            m_num = int(m_item.get("measure"))
        except (TypeError, ValueError):
            continue
        if m_num <= 0:
            continue

        beats = m_item.get("beats")
        if not isinstance(beats, list):
            continue

        events: list[dict[str, Any]] = []
        for b_idx, b_item in enumerate(beats):
            if not isinstance(b_item, dict):
                continue
            try:
                beat_pos = float(b_item.get("beat", b_idx + 1))
            except (TypeError, ValueError):
                beat_pos = float(b_idx + 1)
            beat_pos = max(0.0, beat_pos)

            raw_notes = b_item.get("notes")
            if isinstance(raw_notes, str):
                raw_notes = [raw_notes]
            if not isinstance(raw_notes, list):
                continue

            pcs: list[int] = []
            for tok in raw_notes:
                pc = token_to_pitch_class(str(tok), key_tonic_pc=key_tonic, octave_shift=global_oct)
                if pc is not None:
                    pcs.append(pc)
            if not pcs:
                continue

            try:
                weight = max(0.1, min(3.0, float(b_item.get("weight", 1.0))))
            except (TypeError, ValueError):
                weight = 1.0
            events.append({"beat": beat_pos, "pcs": pcs, "weight": weight})

        if events:
            result[m_num] = events

    return result


def patch_alignment_pack_measures(
    pack: dict[str, Any],
    measure_events: dict[int, list[dict[str, Any]]],
) -> int:
    """
    Replace chroma_frames / frame_onsets ONLY for measures present in `measure_events`.
    Returns the number of measures patched.
    """
    if not measure_events:
        return 0
    chroma_frames = pack.get("chroma_frames")
    frame_measures = pack.get("frame_measures")
    frame_beats = pack.get("frame_beats")
    frame_onsets = pack.get("frame_onsets")
    if (
        not isinstance(chroma_frames, list)
        or not isinstance(frame_measures, list)
        or not isinstance(frame_beats, list)
        or len(chroma_frames) != len(frame_measures)
    ):
        return 0

    idxs_by_measure: dict[int, list[int]] = {}
    for idx, m in enumerate(frame_measures):
        idxs_by_measure.setdefault(int(m), []).append(idx)

    patched = 0
    for m_num, events in measure_events.items():
        idxs = idxs_by_measure.get(m_num)
        if not idxs:
            continue
        sorted_events = sorted(events, key=lambda e: e["beat"])
        if not sorted_events:
            continue

        # Map beat numbers evenly across the frames belonging to this measure
        n_frames = len(idxs)
        min_b = sorted_events[0]["beat"]
        max_b = max(sorted_events[-1]["beat"], min_b + 1.0)
        span_b = max(1.0, (max_b - min_b) + 1.0)

        for local_i, frame_idx in enumerate(idxs):
            rel = local_i / max(1, n_frames)
            # Find the latest event whose normalized start <= rel
            chosen = sorted_events[0]
            is_onset = local_i == 0
            for ev in sorted_events:
                ev_rel = max(0.0, min(0.99, (ev["beat"] - min_b) / span_b))
                if ev_rel <= rel + 1e-6:
                    if ev is not chosen and abs(rel - ev_rel) <= (1.5 / max(1, n_frames)):
                        is_onset = True
                    chosen = ev

            vec = [0.0] * 12
            for pc in chosen["pcs"]:
                vec[pc % 12] += chosen["weight"]
            chroma_frames[frame_idx] = _l2_normalize(vec)
            if isinstance(frame_onsets, list) and frame_idx < len(frame_onsets):
                frame_onsets[frame_idx] = 1.0 if is_onset else 0.0

        patched += 1

    return patched


def detect_empty_measures_in_pack(pack: dict[str, Any], min_empty: int = 1) -> list[int]:
    """Return measure numbers whose average chroma energy is effectively zero."""
    chroma_frames = pack.get("chroma_frames") or []
    frame_measures = pack.get("frame_measures") or []
    if len(chroma_frames) != len(frame_measures) or not frame_measures:
        return []

    by_measure: dict[int, list[list[float]]] = {}
    for vec, m in zip(chroma_frames, frame_measures):
        by_measure.setdefault(int(m), []).append(vec)

    empties: list[int] = []
    for m_num in sorted(by_measure):
        vecs = by_measure[m_num]
        energy = sum(sum(abs(x) for x in v) for v in vecs) / max(1, len(vecs))
        if energy < 0.05:
            empties.append(m_num)
    return empties if len(empties) >= min_empty else []


def _build_proxy_opener(http_proxy: str | None = None, https_proxy: str | None = None):
    proxies: dict[str, str] = {}
    hp = (http_proxy or os.getenv("HTTP_PROXY") or os.getenv("http_proxy") or "").strip()
    sp = (https_proxy or os.getenv("HTTPS_PROXY") or os.getenv("https_proxy") or "").strip()
    if hp:
        proxies["http"] = hp
    if sp:
        proxies["https"] = sp
    if proxies:
        return urllib.request.build_opener(urllib.request.ProxyHandler(proxies))
    return urllib.request.build_opener()


def request_vlm_measure_repair(
    *,
    image_path: Path,
    target_measures: list[int],
    api_url: str,
    api_key: str,
    model: str = "gpt-4o-mini",
    timeout_sec: int = 60,
    http_proxy: str | None = None,
    https_proxy: str | None = None,
) -> dict[int, list[dict[str, Any]]]:
    """Call an OpenAI-compatible vision chat-completions API to transcribe target degraded measures."""
    if not image_path.exists() or not target_measures:
        return {}

    img_b64 = base64.b64encode(image_path.read_bytes()).decode("ascii")
    measure_str = ", ".join(str(m) for m in target_measures)
    prompt = (
        "You are a piano score transcription assistant. Read the attached piano sheet music page "
        "(it may contain BOTH staff notation and Jianpu numbered notation, key label like 1=C, and 8va marks). "
        f"Transcribe ONLY these measure numbers (1-indexed): {measure_str}. "
        "Return STRICT JSON ONLY (no prose) matching this schema:\n"
        '{"key":"1=C","octave_shift":0,"measures":[{"measure":11,"beats":[{"beat":1,"notes":["G","C"]}]}]}\n'
        "Use Western note names (e.g. C, F#, Bb) or Jianpu digits (1-7, #4, b7) matching the key label. "
        "Combine both hands played simultaneously in the same beat."
    )

    body = {
        "model": model,
        "temperature": 0,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/png;base64,{img_b64}"},
                    },
                ],
            }
        ],
    }

    req = urllib.request.Request(
        api_url.strip(),
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key.strip()}",
        },
    )
    opener = _build_proxy_opener(http_proxy=http_proxy, https_proxy=https_proxy)
    with opener.open(req, timeout=timeout_sec) as resp:
        raw = json.loads(resp.read().decode("utf-8", errors="replace"))

    choices = raw.get("choices") or []
    if not choices:
        raise ValueError("VLM 响应缺少 choices")
    content = choices[0].get("message", {}).get("content", "")
    if isinstance(content, list):
        content = "\n".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
    parsed = extract_json_object(str(content))
    return parse_vlm_measure_events(parsed)
