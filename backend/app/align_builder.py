"""
Pure-Python (stdlib-only) alignment pack builder for Phase 2 score following.

Converts .mid/.midi, .musicxml/.xml/.mxl, or prebuilt .json alignment tracks
into a compact 80 ms frame-rate 12-dim L2-normalized Chroma + Onset + Page Anchor
JSON pack consumed by the frontend ScoreFollower (and future native clients).
"""
from __future__ import annotations

import json
import math
import re
import struct
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

HOP_MS = 80
HOP_SEC = HOP_MS / 1000.0
DEFAULT_TEMPO_US = 500_000  # 120 BPM
MAX_PEDAL_EXTEND_SEC = 4.0
LEAD_IN_SEC = 0.16
TAIL_SEC = 0.40
RELEASE_SEC = 0.35

STEP_TO_SEMITONE = {
    "C": 0,
    "D": 2,
    "E": 4,
    "F": 5,
    "G": 7,
    "A": 9,
    "B": 11,
}


@dataclass
class NoteEvent:
    start_sec: float
    end_sec: float
    pitch: int
    velocity: int = 80
    measure: int = 1
    beat: float = 0.0


@dataclass
class MeasureSpan:
    measure: int  # 1-indexed
    start_sec: float
    end_sec: float
    beats_per_measure: float


@dataclass
class ParsedScore:
    source_type: str
    notes: list[NoteEvent]
    measures: list[MeasureSpan]
    total_duration_sec: float
    explicit_page_start_measures: list[int]


def _read_vlq(data: bytes, pos: int, end: int) -> tuple[int, int]:
    val = 0
    while pos < end:
        byte = data[pos]
        pos += 1
        val = (val << 7) | (byte & 0x7F)
        if not (byte & 0x80):
            return val, pos
    return val, pos


def _strip_ns(tag: str) -> str:
    if "}" in tag:
        return tag.split("}", 1)[1]
    return tag


def _build_tick_time_converter(
    tempos: list[tuple[int, int]], ticks_per_beat: int
):
    """Build a piecewise-linear tick -> seconds converter from sorted tempo events."""
    tpb = max(1, ticks_per_beat)
    # Deduplicate same-tick tempos keeping the last one specified
    merged: list[tuple[int, int]] = []
    for tick, us in sorted(tempos, key=lambda x: x[0]):
        if us <= 0:
            continue
        if merged and merged[-1][0] == tick:
            merged[-1] = (tick, us)
        else:
            merged.append((tick, us))
    if not merged or merged[0][0] > 0:
        merged.insert(0, (0, DEFAULT_TEMPO_US))

    segments: list[tuple[int, float, float]] = []  # (start_tick, start_sec, sec_per_tick)
    cur_tick = 0
    cur_sec = 0.0
    for idx, (tick, us) in enumerate(merged):
        if idx > 0:
            prev_tick, prev_us = merged[idx - 1]
            cur_sec += (tick - prev_tick) * (prev_us / 1_000_000.0) / tpb
            cur_tick = tick
        segments.append((cur_tick, cur_sec, (us / 1_000_000.0) / tpb))

    ticks_list = [s[0] for s in segments]

    def tick_to_sec(tick: int) -> float:
        if tick <= 0:
            return 0.0
        # Binary search rightmost segment with start_tick <= tick
        lo, hi = 0, len(ticks_list) - 1
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if ticks_list[mid] <= tick:
                lo = mid
            else:
                hi = mid - 1
        seg_tick, seg_sec, sec_per_tick = segments[lo]
        return seg_sec + (tick - seg_tick) * sec_per_tick

    return tick_to_sec


def _build_measure_map(
    time_sigs: list[tuple[int, int, int]],
    ticks_per_beat: int,
    max_tick: int,
    tick_to_sec,
) -> tuple[list[MeasureSpan], list[tuple[int, int, float]]]:
    """Build MeasureSpan list and tick-indexed segments for (measure, beat)."""
    tpb = max(1, ticks_per_beat)
    merged: list[tuple[int, int, int]] = []
    for tick, num, den in sorted(time_sigs, key=lambda x: x[0]):
        if num <= 0 or den <= 0:
            continue
        if merged and merged[-1][0] == tick:
            merged[-1] = (tick, num, den)
        else:
            merged.append((tick, num, den))
    if not merged or merged[0][0] > 0:
        merged.insert(0, (0, 4, 4))

    spans: list[MeasureSpan] = []
    # (start_tick, start_measure_1based, ticks_per_measure, ticks_per_beat_unit, beats_per_measure)
    sig_segments: list[tuple[int, int, float, float, float]] = []

    measure_num = 1
    end_limit = max(max_tick, tpb)
    for idx, (sig_tick, num, den) in enumerate(merged):
        next_sig_tick = merged[idx + 1][0] if idx + 1 < len(merged) else end_limit
        if next_sig_tick < sig_tick:
            next_sig_tick = sig_tick
        beat_ticks = tpb * (4.0 / den)
        meas_ticks = beat_ticks * num
        if meas_ticks <= 0:
            meas_ticks = tpb * 4.0
            beat_ticks = float(tpb)
        sig_segments.append((sig_tick, measure_num, meas_ticks, beat_ticks, float(num)))

        t = float(sig_tick)
        target = float(next_sig_tick) if idx + 1 < len(merged) else float(max(end_limit, sig_tick + meas_ticks))
        while t < target - 1e-6:
            m_start_tick = int(round(t))
            m_end_tick = int(round(min(t + meas_ticks, target))) if idx + 1 < len(merged) else int(round(t + meas_ticks))
            spans.append(
                MeasureSpan(
                    measure=measure_num,
                    start_sec=tick_to_sec(m_start_tick),
                    end_sec=tick_to_sec(max(m_end_tick, m_start_tick + 1)),
                    beats_per_measure=float(num),
                )
            )
            measure_num += 1
            t += meas_ticks
            if measure_num > 10_000:  # safety guard against malformed files
                break

    if not spans:
        spans.append(MeasureSpan(measure=1, start_sec=0.0, end_sec=max(tick_to_sec(end_limit), 1.0), beats_per_measure=4.0))

    # Build simple lookup structure
    lookup_data = [(s[0], s[1], s[2]) for s in sig_segments]
    return spans, lookup_data


def _tick_to_measure_beat(
    tick: int,
    sig_segments: list[tuple[int, int, float]],
    beats_per_meas_by_seg: list[float],
) -> tuple[int, float]:
    lo, hi = 0, len(sig_segments) - 1
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if sig_segments[mid][0] <= tick:
            lo = mid
        else:
            hi = mid - 1
    seg_tick, start_measure, meas_ticks = sig_segments[lo]
    beats_per_meas = beats_per_meas_by_seg[lo]
    delta = max(0.0, float(tick - seg_tick))
    m_offset = int(delta // meas_ticks)
    rem_ratio = (delta - m_offset * meas_ticks) / meas_ticks
    return start_measure + m_offset, rem_ratio * beats_per_meas


def parse_midi_file(data: bytes) -> ParsedScore:
    """Parse Standard MIDI File (Format 0, 1, or 2) with tempo map and CC 64 sustain pedal."""
    if len(data) < 14 or data[0:4] != b"MThd":
        raise ValueError("无效的 MIDI 文件头（缺少 MThd）")

    hdr_len = struct.unpack(">I", data[4:8])[0]
    if hdr_len < 6 or 8 + hdr_len > len(data):
        raise ValueError("MIDI 文件头长度损坏")

    _fmt, num_tracks, division = struct.unpack(">HHH", data[8:14])
    if division & 0x8000:
        # SMPTE timing fallback
        fps_byte = (division >> 8) & 0xFF
        fps = 256 - fps_byte if fps_byte >= 128 else fps_byte
        if fps == 29:
            fps = 30
        subframes = max(1, division & 0xFF)
        ticks_per_beat = max(1, int(fps * subframes / 2))
    else:
        ticks_per_beat = max(1, division)

    pos = 8 + hdr_len
    tempos: list[tuple[int, int]] = []
    time_sigs: list[tuple[int, int, int]] = []
    # raw_notes: (channel, pitch, velocity, start_tick, end_tick)
    raw_notes: list[tuple[int, int, int, int, int]] = []
    # pedal_events: list of (tick, channel, is_down)
    pedal_events: list[tuple[int, int, bool]] = []
    max_tick = 0
    track_offset = 0

    for _track_idx in range(num_tracks):
        if pos + 8 > len(data):
            break
        chunk_id = data[pos : pos + 4]
        chunk_len = struct.unpack(">I", data[pos + 4 : pos + 8])[0]
        pos += 8
        chunk_end = min(pos + chunk_len, len(data))

        if chunk_id != b"MTrk":
            pos = chunk_end
            continue

        cur = pos
        abs_tick = track_offset if _fmt == 2 else 0
        running_status: int | None = None
        active_notes: dict[tuple[int, int], list[tuple[int, int]]] = {}

        while cur < chunk_end:
            delta, cur = _read_vlq(data, cur, chunk_end)
            abs_tick += delta
            if cur >= chunk_end:
                break

            status_byte = data[cur]
            if status_byte & 0x80:
                cur += 1
                if status_byte < 0xF0:
                    running_status = status_byte
                event_type = status_byte
            else:
                if running_status is None:
                    # Skip unexpected data byte
                    cur += 1
                    continue
                event_type = running_status

            if event_type == 0xFF:
                if cur >= chunk_end:
                    break
                meta_type = data[cur]
                cur += 1
                meta_len, cur = _read_vlq(data, cur, chunk_end)
                meta_end = min(cur + meta_len, chunk_end)
                meta_data = data[cur:meta_end]
                cur = meta_end

                if meta_type == 0x51 and len(meta_data) == 3:
                    us_per_qn = (meta_data[0] << 16) | (meta_data[1] << 8) | meta_data[2]
                    if us_per_qn > 0:
                        tempos.append((abs_tick, us_per_qn))
                elif meta_type == 0x58 and len(meta_data) >= 2:
                    num = meta_data[0]
                    den = 1 << meta_data[1]
                    if num > 0 and den > 0:
                        time_sigs.append((abs_tick, num, den))
                elif meta_type == 0x2F:
                    break
            elif event_type in (0xF0, 0xF7):
                sysex_len, cur = _read_vlq(data, cur, chunk_end)
                cur = min(cur + sysex_len, chunk_end)
            elif event_type >= 0xF0:
                # System common / real-time messages
                if event_type in (0xF1, 0xF3):
                    cur = min(cur + 1, chunk_end)
                elif event_type == 0xF2:
                    cur = min(cur + 2, chunk_end)
            else:
                high = event_type & 0xF0
                ch = event_type & 0x0F
                if high in (0xC0, 0xD0):
                    # Program change / channel pressure: 1 data byte
                    cur = min(cur + 1, chunk_end)
                elif high in (0x80, 0x90, 0xA0, 0xB0, 0xE0):
                    if cur + 2 > chunk_end:
                        break
                    d1 = data[cur]
                    d2 = data[cur + 1]
                    cur += 2

                    if high == 0x90 and d2 > 0:
                        key = (ch, d1)
                        active_notes.setdefault(key, []).append((abs_tick, d2))
                    elif high == 0x80 or (high == 0x90 and d2 == 0):
                        key = (ch, d1)
                        stack = active_notes.get(key)
                        if stack:
                            start_t, vel = stack.pop(0)
                            end_t = max(abs_tick, start_t + 1)
                            raw_notes.append((ch, d1, vel, start_t, end_t))
                    elif high == 0xB0 and d1 == 64:
                        pedal_events.append((abs_tick, ch, d2 >= 64))

        # Close any hanging notes at track end
        for (ch, pitch), stack in active_notes.items():
            for start_t, vel in stack:
                raw_notes.append((ch, pitch, vel, start_t, max(abs_tick, start_t + ticks_per_beat)))

        if abs_tick > max_tick:
            max_tick = abs_tick
        if _fmt == 2:
            track_offset = abs_tick
        pos = chunk_end

    if not raw_notes:
        raise ValueError("MIDI 文件中未解析到任何音符")

    # Exclude GM drum channel (9) if pitched notes exist
    pitched = [n for n in raw_notes if n[0] != 9]
    if pitched:
        raw_notes = pitched

    tick_to_sec = _build_tick_time_converter(tempos, ticks_per_beat)
    max_tick = max(max_tick, max(n[4] for n in raw_notes))

    # Build sustain pedal intervals (per channel, or globally if only one channel carries CC 64)
    pedal_channels = {ch for _, ch, _ in pedal_events}
    use_global_pedal = len(pedal_channels) == 1
    pedal_intervals: dict[int, list[tuple[float, float]]] = {}
    if pedal_events:
        pedal_events.sort(key=lambda x: x[0])
        down_since: dict[int, float] = {}
        end_sec_limit = tick_to_sec(max_tick) + MAX_PEDAL_EXTEND_SEC
        for p_tick, ch, is_down in pedal_events:
            bucket = -1 if use_global_pedal else ch
            t_sec = tick_to_sec(p_tick)
            if is_down:
                if bucket not in down_since:
                    down_since[bucket] = t_sec
            else:
                if bucket in down_since:
                    s_sec = down_since.pop(bucket)
                    if t_sec > s_sec:
                        pedal_intervals.setdefault(bucket, []).append((s_sec, t_sec))
        for bucket, s_sec in down_since.items():
            pedal_intervals.setdefault(bucket, []).append((s_sec, end_sec_limit))

    def extend_for_pedal(ch: int, end_sec: float) -> float:
        if not pedal_intervals:
            return end_sec
        intervals = pedal_intervals.get(-1 if use_global_pedal else ch)
        if not intervals:
            return end_sec
        for p_start, p_end in intervals:
            if p_start <= end_sec < p_end:
                return min(p_end, end_sec + MAX_PEDAL_EXTEND_SEC)
            if p_start > end_sec:
                break
        return end_sec

    measures, sig_segments = _build_measure_map(time_sigs, ticks_per_beat, max_tick, tick_to_sec)
    # Extract beats_per_measure list matching sig_segments
    merged_ts: list[tuple[int, int]] = []
    for tick, num, _den in sorted(time_sigs, key=lambda x: x[0]):
        if num > 0:
            if merged_ts and merged_ts[-1][0] == tick:
                merged_ts[-1] = (tick, num)
            else:
                merged_ts.append((tick, num))
    if not merged_ts or merged_ts[0][0] > 0:
        merged_ts.insert(0, (0, 4))
    bpm_list = [float(x[1]) for x in merged_ts]
    if len(bpm_list) < len(sig_segments):
        bpm_list.extend([4.0] * (len(sig_segments) - len(bpm_list)))

    notes: list[NoteEvent] = []
    max_note_end = 0.0
    for ch, pitch, vel, s_tick, e_tick in raw_notes:
        s_sec = tick_to_sec(s_tick)
        e_sec = max(s_sec + 0.05, tick_to_sec(e_tick))
        e_sec = extend_for_pedal(ch, e_sec)
        meas, beat = _tick_to_measure_beat(s_tick, sig_segments, bpm_list)
        notes.append(
            NoteEvent(
                start_sec=s_sec,
                end_sec=e_sec,
                pitch=pitch,
                velocity=vel,
                measure=meas,
                beat=beat,
            )
        )
        if e_sec > max_note_end:
            max_note_end = e_sec

    notes.sort(key=lambda n: (n.start_sec, n.pitch))
    total_dur = max(max_note_end, measures[-1].end_sec if measures else 1.0)
    return ParsedScore(
        source_type="midi",
        notes=notes,
        measures=measures,
        total_duration_sec=total_dur,
        explicit_page_start_measures=[],
    )


def _natural_sort_key(name: str) -> list[int | str]:
    parts = re.split(r"(\d+)", name.lower())
    return [int(p) if p.isdigit() else p for p in parts]


def parse_midi_zip_file(path: Path) -> ParsedScore:
    """Parse a .zip archive containing one or more movement MIDI files in natural order."""
    try:
        zf = zipfile.ZipFile(path, "r")
    except zipfile.BadZipFile as exc:
        raise ValueError(f"MIDI 压缩包损坏: {exc}") from exc

    with zf:
        members = [
            info
            for info in zf.infolist()
            if not info.is_dir()
            and "__MACOSX/" not in info.filename
            and info.filename.lower().endswith((".mid", ".midi"))
        ]
        if not members:
            raise ValueError("MIDI 压缩包内未找到 .mid / .midi 文件")

        total_uncompressed = sum(m.file_size for m in members)
        if total_uncompressed > 50 * 1024 * 1024:
            raise ValueError("MIDI 压缩包解压体积超过 50 MB 限制")

        members.sort(key=lambda m: _natural_sort_key(Path(m.filename).name))

        all_notes: list[NoteEvent] = []
        all_measures: list[MeasureSpan] = []
        time_offset = 0.0
        measure_offset = 0
        movement_gap_sec = 0.8

        for idx, info in enumerate(members):
            parsed = parse_midi_file(zf.read(info.filename))
            for note in parsed.notes:
                all_notes.append(
                    NoteEvent(
                        start_sec=note.start_sec + time_offset,
                        end_sec=note.end_sec + time_offset,
                        pitch=note.pitch,
                        velocity=note.velocity,
                        measure=note.measure + measure_offset,
                        beat=note.beat,
                    )
                )
            for span in parsed.measures:
                all_measures.append(
                    MeasureSpan(
                        measure=span.measure + measure_offset,
                        start_sec=span.start_sec + time_offset,
                        end_sec=span.end_sec + time_offset,
                        beats_per_measure=span.beats_per_measure,
                    )
                )
            if parsed.measures:
                measure_offset += max(m.measure for m in parsed.measures)
            if idx + 1 < len(members):
                time_offset += parsed.total_duration_sec + movement_gap_sec
            else:
                time_offset += parsed.total_duration_sec

    if not all_notes:
        raise ValueError("MIDI 压缩包中未解析到任何音符")

    all_notes.sort(key=lambda n: (n.start_sec, n.pitch))
    total_dur = max(
        max(n.end_sec for n in all_notes),
        all_measures[-1].end_sec if all_measures else 1.0,
    )
    return ParsedScore(
        source_type="midi_zip",
        notes=all_notes,
        measures=all_measures,
        total_duration_sec=total_dur,
        explicit_page_start_measures=[],
    )


def _load_musicxml_root(path: Path) -> ET.Element:
    suffix = path.suffix.lower()
    if suffix == ".mxl":
        with zipfile.ZipFile(path, "r") as zf:
            xml_member: str | None = None
            names = zf.namelist()
            if "META-INF/container.xml" in names:
                container = ET.fromstring(zf.read("META-INF/container.xml"))
                for elem in container.iter():
                    if _strip_ns(elem.tag) == "rootfile" and elem.attrib.get("full-path"):
                        xml_member = elem.attrib["full-path"]
                        break
            if not xml_member:
                candidates = [
                    n
                    for n in names
                    if n.lower().endswith((".musicxml", ".xml"))
                    and not n.upper().startswith("META-INF/")
                ]
                if not candidates:
                    raise ValueError("MXL 压缩包内未找到 MusicXML 文件")
                xml_member = candidates[0]
            raw = zf.read(xml_member)
            return ET.fromstring(raw)
    raw = path.read_bytes()
    return ET.fromstring(raw)


def _safe_float(text: str | None, default: float) -> float:
    if text is None:
        return default
    try:
        val = float(text.strip())
        return val if math.isfinite(val) else default
    except ValueError:
        return default


def _safe_int(text: str | None, default: int) -> int:
    if text is None:
        return default
    try:
        return int(round(float(text.strip())))
    except ValueError:
        return default


def parse_musicxml_file(path: Path) -> ParsedScore:
    """Parse uncompressed (.musicxml/.xml) or compressed (.mxl) MusicXML piano scores."""
    try:
        root = _load_musicxml_root(path)
    except (zipfile.BadZipFile, ET.ParseError, KeyError) as exc:
        raise ValueError(f"MusicXML 解析失败: {exc}") from exc

    parts = [el for el in list(root) if _strip_ns(el.tag) == "part"]
    if not parts:
        raise ValueError("MusicXML 文件中未找到 <part> 节点")

    all_notes: list[NoteEvent] = []
    measure_spans_map: dict[int, MeasureSpan] = {}
    explicit_pages: list[int] = []

    for part_idx, part in enumerate(parts):
        divisions = 1.0
        tempo_bpm = 120.0
        beats_per_measure = 4.0
        beat_type = 4.0
        cur_time_sec = 0.0
        measure_idx = 0

        for child in list(part):
            if _strip_ns(child.tag) != "measure":
                continue
            measure_idx += 1
            measure_start_sec = cur_time_sec
            cursor_sec = measure_start_sec
            max_cursor_sec = measure_start_sec
            prev_note_start_sec = measure_start_sec
            prev_note_beat = 0.0
            tie_open: dict[tuple[str, int], NoteEvent] = {}

            if part_idx == 0:
                for sub in list(child):
                    if _strip_ns(sub.tag) == "print" and sub.attrib.get("new-page") == "yes":
                        if measure_idx not in explicit_pages:
                            explicit_pages.append(measure_idx)

            for elem in list(child):
                tag = _strip_ns(elem.tag)

                if tag == "attributes":
                    for attr in list(elem):
                        atag = _strip_ns(attr.tag)
                        if atag == "divisions":
                            d = _safe_float(attr.text, divisions)
                            if d > 0:
                                divisions = d
                        elif atag == "time":
                            for tc in list(attr):
                                tctag = _strip_ns(tc.tag)
                                if tctag == "beats":
                                    b = _safe_float(tc.text, beats_per_measure)
                                    if b > 0:
                                        beats_per_measure = b
                                elif tctag == "beat-type":
                                    bt = _safe_float(tc.text, beat_type)
                                    if bt > 0:
                                        beat_type = bt

                elif tag == "direction":
                    for dc in list(elem):
                        dctag = _strip_ns(dc.tag)
                        if dctag == "sound" and dc.attrib.get("tempo"):
                            t = _safe_float(dc.attrib.get("tempo"), tempo_bpm)
                            if t > 0:
                                tempo_bpm = t
                        elif dctag == "direction-type":
                            for dtc in list(dc):
                                if _strip_ns(dtc.tag) == "metronome":
                                    pm = None
                                    for mc in list(dtc):
                                        if _strip_ns(mc.tag) == "per-minute":
                                            pm = _safe_float(mc.text, tempo_bpm)
                                    if pm and pm > 0:
                                        tempo_bpm = pm

                elif tag == "sound" and elem.attrib.get("tempo"):
                    t = _safe_float(elem.attrib.get("tempo"), tempo_bpm)
                    if t > 0:
                        tempo_bpm = t

                elif tag == "backup":
                    dur = 0.0
                    for bc in list(elem):
                        if _strip_ns(bc.tag) == "duration":
                            dur = _safe_float(bc.text, 0.0)
                    sec_per_div = (60.0 / tempo_bpm) / divisions
                    cursor_sec = max(measure_start_sec, cursor_sec - dur * sec_per_div)

                elif tag == "forward":
                    dur = 0.0
                    for fc in list(elem):
                        if _strip_ns(fc.tag) == "duration":
                            dur = _safe_float(fc.text, 0.0)
                    sec_per_div = (60.0 / tempo_bpm) / divisions
                    cursor_sec += dur * sec_per_div
                    if cursor_sec > max_cursor_sec:
                        max_cursor_sec = cursor_sec

                elif tag == "note":
                    is_grace = False
                    is_rest = False
                    is_chord = False
                    dur_divs = 0.0
                    voice = "1"
                    pitch_val: int | None = None
                    tie_start = False
                    tie_stop = False

                    for nc in list(elem):
                        ntag = _strip_ns(nc.tag)
                        if ntag == "grace":
                            is_grace = True
                        elif ntag == "rest":
                            is_rest = True
                        elif ntag == "chord":
                            is_chord = True
                        elif ntag == "duration":
                            dur_divs = _safe_float(nc.text, 0.0)
                        elif ntag == "voice" and nc.text:
                            voice = nc.text.strip()
                        elif ntag == "pitch":
                            step = "C"
                            alter = 0
                            octave = 4
                            for pc in list(nc):
                                pctag = _strip_ns(pc.tag)
                                if pctag == "step" and pc.text:
                                    step = pc.text.strip().upper()
                                elif pctag == "alter":
                                    alter = _safe_int(pc.text, 0)
                                elif pctag == "octave":
                                    octave = _safe_int(pc.text, 4)
                            if step in STEP_TO_SEMITONE:
                                pitch_val = (octave + 1) * 12 + STEP_TO_SEMITONE[step] + alter
                        elif ntag == "tie":
                            t_type = nc.attrib.get("type", "")
                            if t_type == "start":
                                tie_start = True
                            elif t_type == "stop":
                                tie_stop = True

                    if is_grace:
                        continue

                    sec_per_quarter = 60.0 / tempo_bpm
                    dur_sec = max(0.0, (dur_divs / divisions) * sec_per_quarter)
                    note_start = prev_note_start_sec if is_chord else cursor_sec
                    note_beat = (
                        prev_note_beat
                        if is_chord
                        else (note_start - measure_start_sec) / sec_per_quarter * (beat_type / 4.0)
                    )
                    note_end = note_start + max(dur_sec, 0.05)

                    if not is_rest and pitch_val is not None and 0 <= pitch_val <= 127:
                        key = (voice, pitch_val)
                        if tie_stop and key in tie_open:
                            tie_open[key].end_sec = max(tie_open[key].end_sec, note_end)
                            if not tie_start:
                                tie_open.pop(key, None)
                        else:
                            ev = NoteEvent(
                                start_sec=note_start,
                                end_sec=note_end,
                                pitch=pitch_val,
                                velocity=84,
                                measure=measure_idx,
                                beat=max(0.0, note_beat),
                            )
                            all_notes.append(ev)
                            if tie_start:
                                tie_open[key] = ev

                    if not is_chord:
                        prev_note_start_sec = note_start
                        prev_note_beat = note_beat
                        cursor_sec += dur_sec
                        if cursor_sec > max_cursor_sec:
                            max_cursor_sec = cursor_sec

            measure_end_sec = max(max_cursor_sec, measure_start_sec + 0.08)
            cur_time_sec = measure_end_sec

            if measure_idx not in measure_spans_map:
                measure_spans_map[measure_idx] = MeasureSpan(
                    measure=measure_idx,
                    start_sec=measure_start_sec,
                    end_sec=measure_end_sec,
                    beats_per_measure=beats_per_measure,
                )
            else:
                prev_span = measure_spans_map[measure_idx]
                prev_span.end_sec = max(prev_span.end_sec, measure_end_sec)

    if not all_notes:
        raise ValueError("MusicXML 文件中未解析到任何音符")

    all_notes.sort(key=lambda n: (n.start_sec, n.pitch))
    measures = [measure_spans_map[k] for k in sorted(measure_spans_map.keys())]
    if explicit_pages and explicit_pages[0] != 1:
        explicit_pages.insert(0, 1)

    total_dur = max(max(n.end_sec for n in all_notes), measures[-1].end_sec if measures else 1.0)
    return ParsedScore(
        source_type="musicxml",
        notes=all_notes,
        measures=measures,
        total_duration_sec=total_dur,
        explicit_page_start_measures=explicit_pages,
    )


def _compute_page_anchors(
    frame_measures: list[int],
    total_measures: int,
    page_count: int,
    page_start_measures: list[int] | None = None,
) -> list[dict[str, int]]:
    total_frames = len(frame_measures)
    pages = max(1, int(page_count))
    if total_frames == 0:
        return [{"page": 1, "start_frame": 0, "end_frame": 1, "start_measure": 1, "end_measure": 1}]

    if pages == 1:
        return [
            {
                "page": 1,
                "start_frame": 0,
                "end_frame": total_frames,
                "start_measure": 1,
                "end_measure": max(1, total_measures),
            }
        ]

    # Map each 1-indexed measure to its first occurrence frame
    measure_first_frame: dict[int, int] = {}
    for fi, m in enumerate(frame_measures):
        if m not in measure_first_frame:
            measure_first_frame[m] = fi

    def first_frame_for_measure(target_m: int) -> int:
        if target_m in measure_first_frame:
            return measure_first_frame[target_m]
        for fi, m in enumerate(frame_measures):
            if m >= target_m:
                return fi
        return max(0, total_frames - 1)

    start_frames: list[int]
    use_measures = (
        page_start_measures is not None
        and len(page_start_measures) == pages
        and page_start_measures[0] == 1
        and all(
            page_start_measures[i] <= page_start_measures[i + 1]
            for i in range(pages - 1)
        )
    )

    if use_measures and page_start_measures is not None:
        start_frames = [0]
        for p in range(1, pages):
            clamped_m = max(1, min(int(page_start_measures[p]), max(1, total_measures)))
            f = first_frame_for_measure(clamped_m)
            # Ensure monotonic start frames with at least 1 frame per page when possible
            min_f = start_frames[-1] + 1 if start_frames[-1] + 1 < total_frames else start_frames[-1]
            start_frames.append(max(min_f, f))
    elif total_measures >= pages:
        start_frames = [0]
        for p in range(1, pages):
            est_m = 1 + int(round((p * total_measures) / pages))
            est_m = max(1, min(est_m, total_measures))
            f = first_frame_for_measure(est_m)
            min_f = start_frames[-1] + 1 if start_frames[-1] + 1 < total_frames else start_frames[-1]
            start_frames.append(max(min_f, f))
    else:
        start_frames = [min(total_frames - 1, int(round((p * total_frames) / pages))) for p in range(pages)]
        start_frames[0] = 0

    anchors: list[dict[str, int]] = []
    for p in range(pages):
        sf = start_frames[p]
        ef = start_frames[p + 1] if p + 1 < pages else total_frames
        if ef <= sf:
            ef = min(total_frames, sf + 1)
        sm = frame_measures[min(sf, total_frames - 1)]
        em = frame_measures[max(sf, min(ef - 1, total_frames - 1))]
        anchors.append(
            {
                "page": p + 1,
                "start_frame": sf,
                "end_frame": ef,
                "start_measure": sm,
                "end_measure": max(sm, em),
            }
        )
    return anchors


def _build_discrete_note_events(
    parsed: ParsedScore, trim_offset: float, total_frames: int
) -> list[dict[str, Any]]:
    """Cluster nearly simultaneous note onsets (<= 35 ms) into symbolic chord events."""
    sorted_notes = sorted(parsed.notes, key=lambda n: (n.start_sec, n.pitch))
    events: list[dict[str, Any]] = []
    cluster: list[NoteEvent] = []
    cluster_start = 0.0

    def flush_cluster() -> None:
        if not cluster:
            return
        pitches = sorted({int(n.pitch) for n in cluster if 0 <= int(n.pitch) <= 127})
        if not pitches:
            return
        first = cluster[0]
        frame = max(
            0,
            min(total_frames - 1, int(round(max(0.0, cluster_start - trim_offset) / HOP_SEC))),
        )
        events.append(
            {
                "frame": frame,
                "beat": round(max(0.0, float(first.beat)), 2),
                "measure": max(1, int(first.measure)),
                "pitches": pitches,
            }
        )

    for note in sorted_notes:
        if not cluster:
            cluster = [note]
            cluster_start = note.start_sec
        elif note.start_sec - cluster_start <= 0.035:
            cluster.append(note)
        else:
            flush_cluster()
            cluster = [note]
            cluster_start = note.start_sec
    flush_cluster()
    return events


def _synthesize_pack(
    parsed: ParsedScore,
    score_id: int,
    page_count: int,
    custom_page_start_measures: list[int] | None = None,
) -> dict[str, Any]:
    first_note_sec = min(n.start_sec for n in parsed.notes)
    trim_offset = max(0.0, first_note_sec - LEAD_IN_SEC)

    shifted_end = max(n.end_sec for n in parsed.notes) - trim_offset + TAIL_SEC
    total_duration = max(HOP_SEC * 2, shifted_end)
    total_frames = max(1, int(math.ceil(total_duration / HOP_SEC)))

    chroma_acc: list[list[float]] = [[0.0] * 12 for _ in range(total_frames)]
    onset_acc: list[float] = [0.0] * total_frames

    for note in parsed.notes:
        s_sec = max(0.0, note.start_sec - trim_offset)
        e_sec = max(s_sec + 0.05, note.end_sec - trim_offset)
        gain = (max(1, min(127, note.velocity)) / 127.0) ** 0.7

        onset_frame = int(s_sec / HOP_SEC)
        if 0 <= onset_frame < total_frames:
            onset_acc[onset_frame] += gain
        if 0 <= onset_frame + 1 < total_frames:
            onset_acc[onset_frame + 1] += 0.45 * gain

        pc1 = note.pitch % 12
        pc3 = (note.pitch + 7) % 12  # 3rd harmonic (octave + fifth)
        pc5 = (note.pitch + 4) % 12  # 5th harmonic (two octaves + major third)

        f_start = max(0, int(math.floor(s_sec / HOP_SEC)))
        f_end = min(total_frames - 1, int(math.ceil((e_sec + RELEASE_SEC) / HOP_SEC)))

        for fi in range(f_start, f_end + 1):
            t = fi * HOP_SEC
            if t < s_sec:
                continue
            if t <= e_sec:
                amp = gain * math.exp(-0.9 * (t - s_sec))
            else:
                dt_rel = t - e_sec
                if dt_rel > RELEASE_SEC:
                    continue
                amp = gain * math.exp(-0.9 * (e_sec - s_sec)) * math.exp(-6.0 * dt_rel)
            if amp <= 1e-4:
                continue
            row = chroma_acc[fi]
            row[pc1] += amp
            row[pc3] += 0.28 * amp
            row[pc5] += 0.12 * amp

    # L2-normalize chroma frames
    chroma_frames: list[list[float]] = []
    for row in chroma_acc:
        norm = math.sqrt(sum(v * v for v in row))
        if norm > 1e-8:
            chroma_frames.append([round(v / norm, 3) for v in row])
        else:
            chroma_frames.append([0.0] * 12)

    # Normalize onsets by 95th-percentile non-zero peak
    non_zero_onsets = sorted(v for v in onset_acc if v > 0.0)
    if non_zero_onsets:
        p95_idx = min(len(non_zero_onsets) - 1, int(0.95 * len(non_zero_onsets)))
        scale = max(1e-6, non_zero_onsets[p95_idx])
    else:
        scale = 1.0
    frame_onsets = [round(min(1.0, v / scale), 3) for v in onset_acc]

    # Map each frame to (measure_1based, beat_offset)
    frame_measures: list[int] = []
    frame_beats: list[float] = []
    measures = parsed.measures
    m_idx = 0
    for fi in range(total_frames):
        t_orig = fi * HOP_SEC + trim_offset
        while m_idx + 1 < len(measures) and t_orig >= measures[m_idx].end_sec:
            m_idx += 1
        span = measures[m_idx]
        span_dur = max(1e-6, span.end_sec - span.start_sec)
        ratio = max(0.0, min(0.999, (t_orig - span.start_sec) / span_dur))
        frame_measures.append(span.measure)
        frame_beats.append(round(ratio * span.beats_per_measure, 2))

    total_measures = max(frame_measures) if frame_measures else 1

    # Select page anchor source priority: custom -> MusicXML explicit -> even split
    chosen_starts: list[int] | None = None
    if custom_page_start_measures is not None:
        chosen_starts = custom_page_start_measures
    elif len(parsed.explicit_page_start_measures) == max(1, page_count):
        chosen_starts = parsed.explicit_page_start_measures

    page_anchors = _compute_page_anchors(
        frame_measures=frame_measures,
        total_measures=total_measures,
        page_count=page_count,
        page_start_measures=chosen_starts,
    )
    events = _build_discrete_note_events(parsed, trim_offset, total_frames)

    return {
        "version": 1,
        "score_id": int(score_id),
        "source_type": parsed.source_type,
        "hop_ms": HOP_MS,
        "total_frames": total_frames,
        "total_duration_sec": round(total_frames * HOP_SEC, 2),
        "total_measures": total_measures,
        "page_count": max(1, int(page_count)),
        "page_anchors": page_anchors,
        "chroma_frames": chroma_frames,
        "frame_measures": frame_measures,
        "frame_beats": frame_beats,
        "frame_onsets": frame_onsets,
        "events": events,
    }


def _validate_and_normalize_json_pack(
    raw: dict[str, Any], score_id: int, page_count: int
) -> dict[str, Any]:
    chroma_frames = raw.get("chroma_frames")
    if not isinstance(chroma_frames, list) or len(chroma_frames) == 0:
        raise ValueError("JSON 对齐文件缺少有效的 chroma_frames 数组")
    for row in chroma_frames:
        if not isinstance(row, list) or len(row) != 12:
            raise ValueError("chroma_frames 中每一帧必须包含 12 个浮点值")

    total_frames = len(chroma_frames)
    hop_ms = int(raw.get("hop_ms") or HOP_MS)
    norm_chroma: list[list[float]] = []
    for row in chroma_frames:
        vals = [float(v) for v in row]
        norm = math.sqrt(sum(v * v for v in vals))
        if norm > 1e-8:
            norm_chroma.append([round(v / norm, 3) for v in vals])
        else:
            norm_chroma.append([0.0] * 12)

    frame_measures = raw.get("frame_measures")
    if not isinstance(frame_measures, list) or len(frame_measures) != total_frames:
        frame_measures = [1 + (i // 25) for i in range(total_frames)]
    else:
        frame_measures = [max(1, int(m)) for m in frame_measures]

    frame_beats = raw.get("frame_beats")
    if not isinstance(frame_beats, list) or len(frame_beats) != total_frames:
        frame_beats = [round(((i % 25) / 25.0) * 4.0, 2) for i in range(total_frames)]
    else:
        frame_beats = [round(float(b), 2) for b in frame_beats]

    frame_onsets = raw.get("frame_onsets")
    if not isinstance(frame_onsets, list) or len(frame_onsets) != total_frames:
        frame_onsets = [0.0] * total_frames
    else:
        frame_onsets = [round(max(0.0, min(1.0, float(v))), 3) for v in frame_onsets]

    total_measures = max(frame_measures)
    pages = max(1, int(page_count))
    existing_anchors = raw.get("page_anchors")
    if (
        isinstance(existing_anchors, list)
        and len(existing_anchors) == pages
        and all(isinstance(a, dict) and "start_frame" in a and "end_frame" in a for a in existing_anchors)
    ):
        page_anchors = [
            {
                "page": int(a.get("page", idx + 1)),
                "start_frame": max(0, min(total_frames - 1, int(a["start_frame"]))),
                "end_frame": max(1, min(total_frames, int(a["end_frame"]))),
                "start_measure": max(1, int(a.get("start_measure", frame_measures[max(0, min(total_frames - 1, int(a["start_frame"])))]))),
                "end_measure": max(1, int(a.get("end_measure", frame_measures[max(0, min(total_frames - 1, int(a["end_frame"]) - 1))]))),
            }
            for idx, a in enumerate(existing_anchors)
        ]
    else:
        page_anchors = _compute_page_anchors(frame_measures, total_measures, pages, None)

    out: dict[str, Any] = {
        "version": 1,
        "score_id": int(score_id),
        "source_type": "json",
        "hop_ms": hop_ms,
        "total_frames": total_frames,
        "total_duration_sec": round(total_frames * (hop_ms / 1000.0), 2),
        "total_measures": total_measures,
        "page_count": pages,
        "page_anchors": page_anchors,
        "chroma_frames": norm_chroma,
        "frame_measures": frame_measures,
        "frame_beats": frame_beats,
        "frame_onsets": frame_onsets,
    }
    raw_events = raw.get("events")
    if isinstance(raw_events, list):
        norm_events: list[dict[str, Any]] = []
        for ev in raw_events:
            if not isinstance(ev, dict):
                continue
            pitches_raw = ev.get("pitches")
            if not isinstance(pitches_raw, list):
                continue
            try:
                pitches = sorted({int(p) for p in pitches_raw if 0 <= int(p) <= 127})
                if not pitches:
                    continue
                norm_events.append(
                    {
                        "frame": max(0, min(total_frames - 1, int(ev.get("frame", 0)))),
                        "beat": round(max(0.0, float(ev.get("beat", 0.0))), 2),
                        "measure": max(1, int(ev.get("measure", 1))),
                        "pitches": pitches,
                    }
                )
            except (TypeError, ValueError):
                continue
        if norm_events:
            norm_events.sort(key=lambda e: (e["frame"], e["measure"], e["beat"]))
            out["events"] = norm_events
    return out


def build_alignment_pack(
    source_path: Path,
    score_id: int,
    page_count: int = 1,
    custom_page_start_measures: list[int] | None = None,
) -> dict[str, Any]:
    """Build a normalized AlignmentPack dict from a .mid, .zip, .musicxml/.xml/.mxl, or .json file."""
    if not source_path.exists():
        raise FileNotFoundError(f"对齐文件不存在: {source_path}")

    ext = source_path.suffix.lower()
    if ext in (".mid", ".midi"):
        parsed = parse_midi_file(source_path.read_bytes())
        return _synthesize_pack(parsed, score_id, page_count, custom_page_start_measures)
    if ext == ".zip":
        parsed = parse_midi_zip_file(source_path)
        return _synthesize_pack(parsed, score_id, page_count, custom_page_start_measures)
    if ext in (".musicxml", ".xml", ".mxl"):
        parsed = parse_musicxml_file(source_path)
        return _synthesize_pack(parsed, score_id, page_count, custom_page_start_measures)
    if ext == ".json":
        try:
            raw = json.loads(source_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise ValueError(f"JSON 对齐文件格式错误: {exc}") from exc
        if not isinstance(raw, dict):
            raise ValueError("JSON 对齐文件根节点必须为对象")
        pack = _validate_and_normalize_json_pack(raw, score_id, page_count)
        if custom_page_start_measures is not None:
            return reanchor_alignment_pack(pack, page_count, custom_page_start_measures)
        return pack

    raise ValueError(f"不支持的对齐轨格式: {ext}")


def reanchor_alignment_pack(
    pack: dict[str, Any],
    page_count: int,
    page_start_measures: list[int] | None = None,
) -> dict[str, Any]:
    """Recompute page_anchors on an existing AlignmentPack without re-parsing source media."""
    pages = max(1, int(page_count))
    frame_measures = [max(1, int(m)) for m in pack["frame_measures"]]
    total_measures = max(frame_measures) if frame_measures else 1

    if page_start_measures is not None:
        if len(page_start_measures) != pages:
            raise ValueError(f"页码锚点数量（{len(page_start_measures)}）必须等于乐谱总页数（{pages}）")
        if page_start_measures[0] != 1:
            raise ValueError("第 1 页起始小节必须为 1")
        for i in range(pages - 1):
            if page_start_measures[i] > page_start_measures[i + 1]:
                raise ValueError("页码起始小节必须单调非递减")
            if page_start_measures[i] < 1 or page_start_measures[i + 1] > total_measures:
                raise ValueError(f"起始小节必须在 1..{total_measures} 之间")

    updated = dict(pack)
    updated["page_count"] = pages
    updated["total_measures"] = total_measures
    updated["page_anchors"] = _compute_page_anchors(
        frame_measures=frame_measures,
        total_measures=total_measures,
        page_count=pages,
        page_start_measures=page_start_measures,
    )
    return updated


def upgrade_legacy_align_pack_if_needed(
    pack: dict[str, Any],
    source_path: Path | None,
    score_id: int,
    page_count: int,
) -> dict[str, Any] | None:
    """Rebuild a legacy AlignmentPack missing `events` from source MIDI/MusicXML, preserving custom anchors."""
    if pack.get("events") is not None:
        return None
    if not source_path or not source_path.exists():
        return None
    if source_path.suffix.lower() not in (".mid", ".midi", ".zip", ".musicxml", ".xml", ".mxl"):
        return None

    target_pages = max(1, int(page_count))
    preserved_starts: list[int] | None = None
    anchors = pack.get("page_anchors")
    if isinstance(anchors, list) and len(anchors) == target_pages:
        try:
            starts = [int(a.get("start_measure", 0)) for a in anchors if isinstance(a, dict)]
            if (
                len(starts) == target_pages
                and starts[0] == 1
                and all(starts[i] <= starts[i + 1] for i in range(len(starts) - 1))
            ):
                preserved_starts = starts
        except (TypeError, ValueError):
            preserved_starts = None

    try:
        upgraded = build_alignment_pack(
            source_path=source_path,
            score_id=score_id,
            page_count=target_pages,
            custom_page_start_measures=preserved_starts,
        )
    except Exception:
        if preserved_starts is None:
            return None
        try:
            upgraded = build_alignment_pack(
                source_path=source_path,
                score_id=score_id,
                page_count=target_pages,
                custom_page_start_measures=None,
            )
        except Exception:
            return None
    return upgraded if isinstance(upgraded, dict) and upgraded.get("chroma_frames") else None

