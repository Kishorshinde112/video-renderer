"""Deterministic narration-timestamp conversion and unaffected-scene diff verification."""

from __future__ import annotations

import json
from typing import Any

from editor.models import NarrationTimestamp


def seconds_to_frame(seconds: float, fps: int) -> int:
    return max(0, int(round(float(seconds) * float(fps))))


def _scene_windows(scenes: list[dict[str, Any]]) -> list[tuple[str, int, int]]:
    windows: list[tuple[str, int, int]] = []
    cursor = 0
    for sc in scenes:
        sid = str(sc.get("scene_id") or "")
        dur = max(1, int(sc.get("duration_frames") or 1))
        windows.append((sid, cursor, cursor + dur))
        cursor += dur
    return windows


def narration_timestamps_to_captions(
    timestamps: list[NarrationTimestamp],
    scenes: list[dict[str, Any]],
    fps: int,
    *,
    width: int = 1920,
    height: int = 1080,
    safe_margin_px: int = 72,
    font_size: int = 34,
) -> dict[str, list[dict[str, Any]]]:
    """Deterministically convert exact narration timestamps into scene-relative V5 caption layers."""
    windows = _scene_windows(scenes)
    out: dict[str, list[dict[str, Any]]] = {sid: [] for sid, _, _ in windows}
    if not windows or not timestamps:
        return out

    cap_h = max(72, int(round(font_size * 2.5)))
    cap_w = max(240, width - 2 * safe_margin_px)
    cap_y = max(safe_margin_px, height - safe_margin_px - cap_h)

    for idx, ts in enumerate(timestamps, start=1):
        abs_start = seconds_to_frame(ts.start_s, fps)
        abs_end = max(abs_start + 1, seconds_to_frame(ts.end_s, fps))
        for sid, win_s, win_e in windows:
            if ts.scene_id and ts.scene_id != sid:
                continue
            ov_s = max(abs_start, win_s)
            ov_e = min(abs_end, win_e)
            if ov_e <= ov_s:
                continue
            local_s = ov_s - win_s
            local_e = ov_e - win_s
            out[sid].append(
                {
                    "layer_id": f"cap_{idx:03d}_{sid[:12]}",
                    "type": "caption",
                    "z_index": 20,
                    "start_frame": local_s,
                    "end_frame": local_e,
                    "width": cap_w,
                    "height": cap_h,
                    "transform": {"x": safe_margin_px, "y": cap_y},
                    "text": ts.text.strip(),
                    "color": "#F8FAFC",
                    "text_style": {
                        "font_size": font_size,
                        "font_weight": 600,
                        "align": "center",
                        "wrap": True,
                        "text_backdrop": {
                            "enabled": True,
                            "color": "rgba(6,10,18,0.78)",
                        },
                    },
                }
            )
    return out


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def verify_unaffected_scenes_preserved(
    before_spec: dict[str, Any] | None,
    after_spec: dict[str, Any] | None,
    allowed_scene_ids: list[str] | set[str],
) -> dict[str, Any]:
    """Compare before/after V5 timelines and verify scenes outside allowed_scene_ids are untouched."""
    if not before_spec or not after_spec:
        return {
            "preserved": True,
            "changed_scene_ids": [],
            "unexpected_changes": [],
            "checked": False,
        }
    allowed = {str(s) for s in allowed_scene_ids if s}
    before_map = {str(s.get("scene_id")): s for s in (before_spec.get("scenes") or [])}
    after_map = {str(s.get("scene_id")): s for s in (after_spec.get("scenes") or [])}

    changed: list[str] = []
    unexpected: list[str] = []
    all_ids = sorted(set(before_map) | set(after_map))
    for sid in all_ids:
        b = before_map.get(sid)
        a = after_map.get(sid)
        if _canonical_json(b) != _canonical_json(a):
            changed.append(sid)
            if allowed and sid not in allowed:
                unexpected.append(sid)

    return {
        "preserved": len(unexpected) == 0,
        "changed_scene_ids": changed,
        "unexpected_changes": unexpected,
        "checked": True,
    }
