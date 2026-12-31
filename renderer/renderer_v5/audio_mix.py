#!/usr/bin/env python3
"""Multi-track FFmpeg audio mixer for Video Studio V5 (Phase 10).

Capabilities:
- Independent voiceover, music, and SFX tracks + master bus normalization
- Safe library file resolution OR deterministic procedural SFX & music cues:
  `synth:voice`, `synth:pad`, `synth:chime`, `synth:click`,
  `synth:whoosh_up`, `synth:whoosh_down`, `synth:riser`, `synth:impact`,
  `synth:type_tick`, `synth:mech_hum`, `synth:pop`, `synth:ui_select`,
  `synth:send_swoosh`, `synth:ambient_bed`
- Host-side TTS pre-synthesis helper (`--prepare-tts`) for portable Colab bundles
- Frame-accurate trim (`in_frame`/`out_frame`), loop, delay (`adelay`), fades (`afade`)
- Real FFmpeg `acrossfade` for sequential/overlapping tracks (`crossfade_from` / `bus_id`)
- Equal-power stereo `pan` and animated piecewise-linear `pan_keyframes`
- `highpass_hz`, `lowpass_hz`, `pitch_semitones`, chained `atempo` (`playback_rate`), `reverse`
- Piecewise-linear `volume_keyframes` (`volume='...':eval=frame`)
- Lookahead smooth sidechain music ducking (`duck_attack_ms`, `duck_release_ms`, `duck_lookahead_ms`)
- Pure-Python pre-duck music beat & BPM estimator (`beat_frames`, `bar_frames`, `estimated_bpm`)
- Two-pass linear EBU R128 loudness normalization (`loudnorm`, fallback to single-pass on silence)
- Audio-only stream-copy remux fast-path (`remux_video_with_audio`, `video_stream_md5`)
- Objective `volumedetect` and `silencedetect` QC reporting

Missing real asset files raise explicit errors; never silently substitutes synthetic audio for real files.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path
from typing import Any


def _resolve_bin(name: str, env_var: str, default: str) -> str:
    ev = os.environ.get(env_var)
    if ev and Path(ev).is_file():
        return ev
    if default and Path(default).is_file():
        return default
    return shutil.which(name) or default or name


FFPROBE = os.environ.get("STUDIO_FFPROBE") or shutil.which("ffprobe") or "/data/video-studio/bin/ffprobe"
FFMPEG = _resolve_bin("ffmpeg", "STUDIO_FFMPEG", "/data/video-studio/bin/ffmpeg")
FFPROBE = _resolve_bin("ffprobe", "STUDIO_FFPROBE", "/data/video-studio/bin/ffprobe")
TTS_PY = _resolve_bin("python3", "STUDIO_TTS_PYTHON", "/data/video-studio/.venv/bin/python")
TTS_SCRIPT = os.environ.get("STUDIO_TTS_SCRIPT") or "/data/spikes/studio/tts.py"
TTS_CACHE_DIR = Path(
    os.environ.get("STUDIO_TTS_CACHE_DIR") or "/data/spikes/studio-v5-staging/staging_data/tts_cache"
)
DEFAULT_TTS_VOICES = {
    "en": "en-US-AndrewNeural",
    "hi": "hi-IN-SwaraNeural",
    "mr": "mr-IN-AarohiNeural",
}
SAMPLE_RATE = 48000

SYNTH_SPECS: dict[str, str] = {
    "synth:voice": "0.35*sin(2*PI*190*t)*(0.5+0.5*sin(2*PI*3.2*t))*exp(-0.15*mod(t,1.2))",
    "synth:pad": "0.18*(sin(2*PI*196*t)+0.65*sin(2*PI*246.94*t)+0.55*sin(2*PI*293.66*t))",
    "synth:chime": "0.32*(sin(2*PI*880*t)+0.5*sin(2*PI*1320*t))*exp(-5.5*t)",
    "synth:click": "0.45*sin(2*PI*1800*t)*exp(-48*t)",
    "synth:type_tick": "0.34*(sin(2*PI*2350*t)+0.45*sin(2*PI*980*t))*exp(-68*t)",
    "synth:pop": "0.42*sin(2*PI*(320+440*min(t/0.09,1))*t)*exp(-22*t)",
    "synth:ui_select": "0.30*(sin(2*PI*(520+260*min(t/0.14,1))*t)+0.35*sin(2*PI*1040*t))*exp(-14*t)",
    "synth:riser": "0.28*(sin(2*PI*(140+520*pow(t/max(0.2,1.2),2))*t)+0.3*sin(2*PI*(280+1040*pow(t/max(0.2,1.2),2))*t))*min(1,t/0.45)",
    "synth:impact": "0.58*sin(2*PI*(118*exp(-4.5*t)+38)*t)*exp(-3.4*t)+0.18*sin(2*PI*420*t)*exp(-32*t)",
    "synth:mech_hum": "0.16*(sin(2*PI*110*t)+0.55*sin(2*PI*220*t)+0.22*sin(2*PI*330*t))*(0.86+0.14*sin(2*PI*6.0*t))",
    "synth:tick": "0.42*(sin(2*PI*2200*t)+0.35*sin(2*PI*4400*t))*exp(-85*t)",
    "synth:beep": "0.34*(sin(2*PI*1480*t)+0.2*sin(2*PI*2960*t))*min(1,t/0.008)*exp(-9*t)",
    "synth:sonar_ping": "0.34*(sin(2*PI*1120*t)+0.25*sin(2*PI*2240*t))*min(1,t/0.01)*exp(-3.2*t)",
    # Warm 120 BPM musical ambient bed (gentle chord swell + soft 120 BPM pulse every 0.5s)
    "synth:ambient_bed": (
        "0.11*(sin(2*PI*130.81*t)+0.55*sin(2*PI*196.00*t)+0.45*sin(2*PI*246.94*t)+0.35*sin(2*PI*329.63*t))"
        "+0.12*sin(2*PI*(95*exp(-18*mod(t,0.5))+48)*mod(t,0.5))*exp(-9.5*mod(t,0.5))"
        "+0.045*sin(2*PI*523.25*t)*exp(-14*mod(t+0.25,0.5))"
    ),
}

MUSIC_BED_SPECS: dict[str, str] = {
    "bed:ambient_maritime": (
        "0.11*(sin(2*PI*110.00*t)+0.60*sin(2*PI*164.81*t)+0.45*sin(2*PI*220.00*t)+0.30*sin(2*PI*261.63*t))"
        "*(0.78+0.22*sin(2*PI*0.18*t))"
        "+0.08*sin(2*PI*(78*exp(-14*mod(t,0.714))+46)*mod(t,0.714))*exp(-7.5*mod(t,0.714))"
    ),
    "bed:tech_pulse": (
        "0.09*(sin(2*PI*130.81*t)+0.50*sin(2*PI*196.00*t)+0.40*sin(2*PI*261.63*t)+0.28*sin(2*PI*392.00*t))"
        "+0.12*sin(2*PI*(102*exp(-20*mod(t,0.517))+52)*mod(t,0.517))*exp(-10*mod(t,0.517))"
        "+0.05*sin(2*PI*523.25*t)*exp(-16*mod(t+0.258,0.517))"
    ),
    "bed:documentary_warm": (
        "0.12*(sin(2*PI*146.83*t)+0.55*sin(2*PI*220.00*t)+0.42*sin(2*PI*293.66*t)+0.25*sin(2*PI*369.99*t))"
        "*(0.75+0.25*sin(2*PI*0.22*t))"
        "+0.05*sin(2*PI*73.42*t)*(0.6+0.4*sin(2*PI*0.33*t))"
    ),
    "bed:calm_corporate": (
        "0.10*(sin(2*PI*164.81*t)+0.55*sin(2*PI*246.94*t)+0.40*sin(2*PI*329.63*t))"
        "+0.07*sin(2*PI*493.88*t)*exp(-11*mod(t,0.571))"
        "+0.08*sin(2*PI*(96*exp(-16*mod(t,0.571))+55)*mod(t,0.571))*exp(-9.5*mod(t,0.571))"
    ),
    "bed:tension_underscore": (
        "0.12*(sin(2*PI*82.41*t)+0.45*sin(2*PI*123.47*t)+0.35*sin(2*PI*155.56*t))"
        "*(0.72+0.28*sin(2*PI*0.4*t))"
        "+0.09*sin(2*PI*(65*exp(-18*mod(t,0.625))+40)*mod(t,0.625))*exp(-11*mod(t,0.625))"
    ),
}

NOISE_SWEEP_SPECS: set[str] = {
    "synth:whoosh",
    "synth:whoosh_up",
    "synth:whoosh_down",
    "synth:send_swoosh",
    "synth:water_hiss",
}


def _is_synth_source(src: str) -> bool:
    return src in SYNTH_SPECS or src in MUSIC_BED_SPECS or src in NOISE_SWEEP_SPECS


def _build_synth_input(src: str, clip_dur: float, sr: int = SAMPLE_RATE) -> tuple[list[str], list[str]]:
    """Return (ffmpeg_input_args, extra_pre_filters) for deterministic procedural cues."""
    d = max(0.05, float(clip_dur))
    if src == "synth:whoosh":
        env = f"0.44*sin(PI*min(1,t/{d:.4f}))"
        inp = ["-f", "lavfi", "-i", f"anoisesrc=color=pink:amplitude=0.78:sample_rate={sr}:duration={d:.4f}:seed=109"]
        pre = ["bandpass=f=1100:width_type=o:w=1.8", f"volume='{env}':eval=frame", "equalizer=f=850:t=o:w=2:g=3"]
        return inp, pre
    if src == "synth:water_hiss":
        env = f"0.34*(0.82+0.18*sin(2*PI*3.7*t))*min(1,t/0.08)*min(1,({d:.4f}-t)/0.08)"
        inp = ["-f", "lavfi", "-i", f"anoisesrc=color=pink:amplitude=0.68:sample_rate={sr}:duration={d:.4f}:seed=404"]
        pre = ["highpass=f=680", "lowpass=f=4800", "bandpass=f=2100:width_type=o:w=2.2", f"volume='{env}':eval=frame"]
        return inp, pre
    if src == "synth:whoosh_up":
        f_expr = f"260+2600*min(1,t/{d:.4f})"
        env = f"0.42*sin(PI*min(1,t/{d:.4f}))"
        inp = ["-f", "lavfi", "-i", f"anoisesrc=color=pink:amplitude=0.75:sample_rate={sr}:duration={d:.4f}:seed=101"]
        pre = [f"bandpass=f=1200:width_type=o:w=1.6", f"volume='{env}':eval=frame", f"equalizer=f=900:t=o:w=2:g=4"]
        _ = f_expr
        return inp, pre
    if src == "synth:whoosh_down":
        env = f"0.40*sin(PI*min(1,t/{d:.4f}))"
        inp = ["-f", "lavfi", "-i", f"anoisesrc=color=pink:amplitude=0.75:sample_rate={sr}:duration={d:.4f}:seed=202"]
        pre = [f"lowpass=f=2200", f"highpass=f=160", f"volume='{env}':eval=frame"]
        return inp, pre
    if src == "synth:send_swoosh":
        env = f"0.38*pow(sin(PI*min(1,t/{d:.4f})),0.8)"
        inp = ["-f", "lavfi", "-i", f"anoisesrc=color=white:amplitude=0.48:sample_rate={sr}:duration={d:.4f}:seed=303"]
        pre = [f"bandpass=f=1800:width_type=o:w=1.8", f"volume='{env}':eval=frame"]
        return inp, pre
    expr = SYNTH_SPECS.get(src) or MUSIC_BED_SPECS[src]
    return ["-f", "lavfi", "-i", f"aevalsrc='{expr}':s={sr}:d={d:.4f}"], []


def _synthesize_tts(
    text: str,
    voice_id: str | None,
    fps: float,
    start_frame: int,
    rate: str = "+0%",
) -> tuple[Path, list[dict[str, Any]], list[dict[str, Any]]]:
    clean = str(text or "").strip()
    if not clean:
        raise ValueError("AUDIO_TTS_EMPTY_TEXT")
    voice = str(voice_id or DEFAULT_TTS_VOICES["en"]).strip()
    if not re.match(r"^[A-Za-z0-9_-]{4,64}$", voice):
        raise ValueError(f"INVALID_TTS_VOICE_ID: {voice}")
    rate_clean = str(rate or "+0%").strip()
    if not re.match(r"^[+-]\d{1,2}%$", rate_clean):
        rate_clean = "+0%"
    TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(f"{voice}|{rate_clean}|{clean}".encode("utf-8")).hexdigest()[:20]
    mp3 = TTS_CACHE_DIR / f"{key}.mp3"
    wj = TTS_CACHE_DIR / f"{key}.json"
    if not (mp3.is_file() and mp3.stat().st_size > 100 and wj.is_file()):
        if not Path(TTS_SCRIPT).is_file():
            raise RuntimeError(
                f"TTS_SCRIPT_MISSING: '{TTS_SCRIPT}' unavailable; pre-synthesize TTS on host and bundle asset_src."
            )
        import time as _time
        last_err = "unknown"
        for _attempt in range(2):
            proc = subprocess.run(
                [TTS_PY, TTS_SCRIPT, voice, str(mp3), str(wj), rate_clean],
                input=clean,
                text=True,
                capture_output=True,
                timeout=90,
            )
            if proc.returncode == 0 and mp3.is_file():
                last_err = None
                break
            err_tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-1:] or ["unknown"]
            last_err = err_tail[0]
            if _attempt == 0 and re.search(r"1006|timeout|connection|turn\.start|temporary", last_err, re.I):
                _time.sleep(2.0)
                continue
            break
        if last_err is not None or not mp3.is_file():
            raise RuntimeError(f"TTS_SYNTH_FAILED ({voice}): {last_err}")
    raw_words = json.loads(wj.read_text(encoding="utf-8")) if wj.is_file() else []
    words = [
        {
            "word": str(w.get("w", "")),
            "start_frame": start_frame + int(round(float(w.get("t", 0.0)) * fps)),
            "end_frame": max(
                start_frame + int(round(float(w.get("t", 0.0)) * fps)) + 1,
                start_frame + int(round((float(w.get("t", 0.0)) + float(w.get("d", 0.1))) * fps)),
            ),
        }
        for w in raw_words
    ]
    sentences: list[dict[str, Any]] = []
    if words:
        sentences.append(
            {
                "text": clean,
                "start_frame": words[0]["start_frame"],
                "end_frame": words[-1]["end_frame"],
            }
        )
    return mp3, words, sentences


def prepare_tts_portable(
    timeline: dict[str, Any],
    assets_dir: str | Path,
) -> dict[str, Any]:
    """Host-side pre-synthesis: clone timeline, replace `tts_text` with portable bundled MP3 assets."""
    out_dir = Path(assets_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    fps = float(timeline.get("fps", 30))
    cloned = json.loads(json.dumps(timeline))
    bundled_files: dict[str, str] = {}
    generated: list[dict[str, Any]] = []
    for tr in cloned.get("audio_tracks") or []:
        if tr.get("tts_text") and not tr.get("asset_src"):
            sf = max(0, int(tr.get("start_frame", 0)))
            voice = tr.get("voice_id") or DEFAULT_TTS_VOICES.get(str(cloned.get("language", "en")), DEFAULT_TTS_VOICES["en"])
            rate = tr.get("tts_rate") or "+0%"
            mp3, words, sents = _synthesize_tts(tr["tts_text"], voice, fps, sf, rate=rate)
            safe_tid = re.sub(r"[^A-Za-z0-9_-]", "_", str(tr.get("track_id") or "vo"))
            arc_name = f"tts_{safe_tid}_{mp3.stem[:10]}.mp3"
            dest = out_dir / arc_name
            shutil.copy2(mp3, dest)
            tr["asset_src"] = arc_name
            tr["voice_id"] = voice
            if not tr.get("word_timestamps"):
                tr["word_timestamps"] = words
            if not tr.get("sentence_timestamps"):
                tr["sentence_timestamps"] = sents
            bundled_files[arc_name] = str(dest)
            generated.append(
                {
                    "track_id": tr.get("track_id"),
                    "asset_src": arc_name,
                    "voice_id": voice,
                    "word_count": len(words),
                    "bytes": dest.stat().st_size,
                    "sha256": hashlib.sha256(dest.read_bytes()).hexdigest(),
                }
            )
    return {
        "timeline": cloned,
        "bundled_audio_files": bundled_files,
        "generated": generated,
    }


def _resolve_safe_asset(asset_src: str, library_dir: str) -> Path:
    if str(asset_src).lower().startswith(("http://", "https://")):
        raise FileNotFoundError(
            f"AUDIO_ASSET_NOT_FOUND: external URL was not pre-fetched and bundled on server before Colab dispatch: {asset_src}"
        )
    if ".." in asset_src or asset_src.startswith("/") or "\\" in asset_src:
        raise ValueError(f"INVALID_AUDIO_ASSET_PATH: {asset_src}")
    base = Path(library_dir).resolve()
    cand = (base / os.path.basename(asset_src)).resolve()
    if cand.parent != base:
        raise ValueError(f"INVALID_AUDIO_ASSET_PATH: {asset_src}")
    if not cand.is_file():
        raise FileNotFoundError(f"AUDIO_ASSET_NOT_FOUND: {asset_src}")
    return cand


def _build_atempo_chain(rate: float) -> list[str]:
    """Chain FFmpeg atempo filters so any rate in [0.25, 4.0] preserves pitch."""
    r = max(0.25, min(4.0, float(rate)))
    if abs(r - 1.0) < 0.005:
        return []
    parts: list[str] = []
    while r > 2.0:
        parts.append("atempo=2.0")
        r /= 2.0
    while r < 0.5:
        parts.append("atempo=0.5")
        r /= 0.5
    parts.append(f"atempo={r:.4f}")
    return parts


def _build_piecewise_expr(kfs: list[dict[str, Any]], start_f: float, fps: float, lo: float, hi: float, default_v: float, transform_fn=None) -> str:
    if not kfs:
        v = transform_fn(default_v) if transform_fn else default_v
        return f"{v:.4f}"
    kfs_sorted = sorted(kfs, key=lambda x: float(x["frame"]))
    pts: list[tuple[float, float]] = []
    for k in kfs_sorted:
        t_sec = max(0.0, (float(k["frame"]) - start_f) / fps)
        raw_v = max(lo, min(hi, float(k["value"])))
        v = float(transform_fn(raw_v)) if transform_fn else raw_v
        pts.append((t_sec, v))
    if len(pts) == 1:
        return f"{pts[0][1]:.4f}"
    expr = f"{pts[-1][1]:.4f}"
    for i in range(len(pts) - 2, -1, -1):
        t0, v0 = pts[i]
        t1, v1 = pts[i + 1]
        if t1 <= t0:
            seg = f"{v1:.4f}"
        else:
            slope = (v1 - v0) / (t1 - t0)
            seg = f"({v0:.4f}+{slope:.5f}*(t-{t0:.4f}))"
        expr = f"if(lt(t,{t1:.4f}),{seg},{expr})"
    return f"if(lt(t,{pts[0][0]:.4f}),{pts[0][1]:.4f},{expr})"


def _build_volume_expr(track: dict[str, Any], fps: float, base_vol: float) -> str:
    vf = track.get("volume_keyframes")
    kfs = (vf or {}).get("keyframes") or []
    return _build_piecewise_expr(kfs, float(track.get("start_frame", 0)), fps, 0.0, 4.0, base_vol)


def _equal_power_gains(pan: float) -> tuple[float, float]:
    p = max(-1.0, min(1.0, float(pan)))
    theta = (p + 1.0) * (math.pi * 0.25)
    return round(math.cos(theta) * math.sqrt(2.0), 4), round(math.sin(theta) * math.sqrt(2.0), 4)


def _render_raw_clip_wav(
    track: dict[str, Any],
    fps: float,
    library_dir: str,
    out_wav: Path,
    sr: int = SAMPLE_RATE,
) -> tuple[dict[str, Any], float, int]:
    """Render trimmed/filtered/panned clip BEFORE timeline adelay/apad so crossfades stay exact."""
    src = str(track.get("asset_src") or "")
    start_f = max(0, int(track.get("start_frame", 0)))
    end_f = max(start_f + 1, int(track.get("end_frame", start_f + 1)))
    seg_dur = max(0.02, (end_f - start_f) / fps)
    in_sec = max(0.0, int(track.get("in_frame", 0)) / fps)
    out_frame = track.get("out_frame")
    trim_end = (int(out_frame) / fps) if out_frame is not None else (in_sec + seg_dur)
    clip_dur = max(0.02, min(seg_dur, trim_end - in_sec))
    base_vol = max(0.0, min(4.0, float(track.get("volume", 1.0))))
    fade_in = max(0.0, int(track.get("fade_in_frames", 0)) / fps)
    fade_out = max(0.0, int(track.get("fade_out_frames", 0)) / fps)
    loop = bool(track.get("loop", False))
    pb_rate = float(track.get("playback_rate", 1.0) or 1.0)
    reverse = bool(track.get("reverse", False))
    pitch_st = float(track.get("pitch_semitones", 0.0) or 0.0)
    hp_hz = track.get("highpass_hz")
    lp_hz = track.get("lowpass_hz")

    tts_meta: dict[str, Any] = {"tts_generated": False, "word_timestamps": [], "sentence_timestamps": []}
    pre_filters: list[str] = []
    is_synth = False
    if _is_synth_source(src):
        is_synth = True
        inp, pre_filters = _build_synth_input(src, clip_dur * max(1.0, pb_rate), sr=sr)
    elif src:
        real_path = _resolve_safe_asset(src, library_dir)
        inp = []
        if loop:
            inp += ["-stream_loop", "-1"]
        inp += ["-i", str(real_path)]
    elif track.get("tts_text"):
        tts_mp3, tts_words, tts_sents = _synthesize_tts(
            track["tts_text"], track.get("voice_id"), fps, start_f, rate=str(track.get("tts_rate") or "+0%")
        )
        tts_meta = {
            "tts_generated": True,
            "word_timestamps": tts_words,
            "sentence_timestamps": tts_sents,
            "voice_id": track.get("voice_id") or DEFAULT_TTS_VOICES["en"],
            "tts_mp3": str(tts_mp3),
        }
        inp = ["-i", str(tts_mp3)]
    else:
        raise ValueError(f"AUDIO_SOURCE_MISSING: track '{track.get('track_id')}' requires asset_src or tts_text")

    filters: list[str] = list(pre_filters)
    if not is_synth:
        filters.append(f"atrim=start={in_sec:.4f}:end={in_sec + clip_dur * max(1.0, pb_rate):.4f},asetpts=PTS-STARTPTS")
    else:
        filters.append("asetpts=PTS-STARTPTS")
    filters.append(f"aformat=sample_rates={sr}:channel_layouts=stereo")

    if abs(pitch_st) >= 0.05:
        factor = max(0.5, min(2.0, 2.0 ** (pitch_st / 12.0)))
        filters.append(f"asetrate={int(round(sr * factor))},aresample={sr}")
        filters.extend(_build_atempo_chain(1.0 / factor))

    if abs(pb_rate - 1.0) >= 0.005:
        filters.extend(_build_atempo_chain(pb_rate))

    if reverse:
        filters.append("areverse")

    if hp_hz is not None:
        filters.append(f"highpass=f={max(20.0, min(12000.0, float(hp_hz))):.1f}")
    if lp_hz is not None:
        filters.append(f"lowpass=f={max(80.0, min(22000.0, float(lp_hz))):.1f}")

    # Enforce clip duration cleanly after rate/reverse
    filters.append(f"atrim=0:{clip_dur:.4f},asetpts=PTS-STARTPTS")

    vol_expr = _build_volume_expr(track, fps, base_vol)
    if "if(" in vol_expr:
        filters.append(f"volume='{vol_expr}':eval=frame")
    else:
        filters.append(f"volume={vol_expr}")

    if fade_in > 0.005:
        filters.append(f"afade=t=in:st=0:d={min(fade_in, clip_dur):.4f}")
    if fade_out > 0.005:
        st_out = max(0.0, clip_dur - fade_out)
        filters.append(f"afade=t=out:st={st_out:.4f}:d={min(fade_out, clip_dur):.4f}")

    # Apply static or animated equal-power stereo panning
    pan_kfs = (track.get("pan_keyframes") or {}).get("keyframes") or []
    pan_val = max(-1.0, min(1.0, float(track.get("pan", 0.0) or 0.0)))
    use_pan_graph = bool(pan_kfs)
    if use_pan_graph:
        gl_expr = _build_piecewise_expr(pan_kfs, float(start_f), fps, -1.0, 1.0, pan_val, lambda p: _equal_power_gains(p)[0])
        gr_expr = _build_piecewise_expr(pan_kfs, float(start_f), fps, -1.0, 1.0, pan_val, lambda p: _equal_power_gains(p)[1])
        fc = (
            f"[0:a]{','.join(filters)},asplit=2[pl][pr];"
            f"[pl]pan=mono|c0=0.5*c0+0.5*c1,volume='{gl_expr}':eval=frame[l];"
            f"[pr]pan=mono|c0=0.5*c0+0.5*c1,volume='{gr_expr}':eval=frame[r];"
            f"[l][r]amerge=inputs=2[out]"
        )
        cmd = [FFMPEG, "-v", "error", "-y", *inp, "-filter_complex", fc, "-map", "[out]", "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2", str(out_wav)]
    else:
        if abs(pan_val) >= 0.01:
            gl, gr = _equal_power_gains(pan_val)
            filters.append(f"pan=stereo|c0={gl:.4f}*c0|c1={gr:.4f}*c1")
        cmd = [FFMPEG, "-v", "error", "-y", *inp, "-af", ",".join(filters), "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2", str(out_wav)]

    subprocess.run(cmd, check=True)
    return tts_meta, clip_dur, start_f


def _place_on_timeline(clip_wav: Path, start_f: int, fps: float, total_dur: float, out_wav: Path, sr: int = SAMPLE_RATE) -> None:
    delay_ms = int(round((start_f / fps) * 1000.0))
    flts: list[str] = []
    if delay_ms > 0:
        flts.append(f"adelay={delay_ms}|{delay_ms}")
    flts.append(f"apad=whole_dur={total_dur:.4f}")
    flts.append(f"atrim=0:{total_dur:.4f}")
    subprocess.run(
        [FFMPEG, "-v", "error", "-y", "-i", str(clip_wav), "-af", ",".join(flts), "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2", str(out_wav)],
        check=True,
    )


def _measure_audio_qc(wav_path: Path) -> dict[str, Any]:
    cmd = [
        FFMPEG, "-hide_banner", "-i", str(wav_path),
        "-af", "volumedetect,silencedetect=noise=-50dB:d=0.4",
        "-f", "null", "-",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    log = (res.stderr or "") + "\n" + (res.stdout or "")
    mean_m = re.search(r"mean_volume:\s*([-0-9.]+)\s*dB", log)
    max_m = re.search(r"max_volume:\s*([-0-9.]+)\s*dB", log)
    silences = [float(x) for x in re.findall(r"silence_duration:\s*([0-9.]+)", log)]
    mean_db = float(mean_m.group(1)) if mean_m else -91.0
    max_db = float(max_m.group(1)) if max_m else -91.0
    return {
        "mean_volume_db": round(mean_db, 2),
        "max_volume_db": round(max_db, 2),
        "clipping_detected": max_db >= -0.05,
        "silent_duration_s": round(sum(silences), 3),
        "silence_segments": len(silences),
    }


def analyze_music_beats(wav_path: str | Path, fps: float) -> dict[str, Any]:
    """Pure-Python onset-flux beat & BPM estimator run on pre-ducked music stems."""
    p = Path(wav_path)
    if not p.is_file():
        return {"beat_frames": [], "bar_frames": [], "estimated_bpm": None, "bpm_confidence": 0.0}
    with wave.open(str(p), "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        sw = wf.getsampwidth()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)
    if sw != 2 or nframes < sr // 2:
        return {"beat_frames": [], "bar_frames": [], "estimated_bpm": None, "bpm_confidence": 0.0}

    hop_s = 0.01  # 10 ms (100 Hz envelope)
    hop = max(1, int(round(sr * hop_s)))
    step = ch * 2
    energies: list[float] = []
    # Fast subsampled RMS per 10ms hop
    stride_s = max(1, hop // 48)
    for start in range(0, nframes - hop + 1, hop):
        acc = 0.0
        cnt = 0
        end = start + hop
        for i in range(start, end, stride_s):
            off = i * step
            s = struct.unpack_from("<h", raw, off)[0] / 32768.0
            acc += s * s
            cnt += 1
        energies.append(math.sqrt(acc / max(1, cnt)))

    if len(energies) < 40:
        return {"beat_frames": [], "bar_frames": [], "estimated_bpm": None, "bpm_confidence": 0.0}

    # Positive energy flux (onset strength)
    flux = [0.0]
    for i in range(1, len(energies)):
        d = energies[i] - energies[i - 1]
        flux.append(d if d > 0.0 else 0.0)
    mx = max(flux) or 1.0
    if mx < 1e-4:
        return {"beat_frames": [], "bar_frames": [], "estimated_bpm": None, "bpm_confidence": 0.0}
    flux = [v / mx for v in flux]

    # Peak picking with adaptive local mean + 220ms minimum gap
    win = 25
    min_gap = 22
    peaks: list[int] = []
    for i in range(2, len(flux) - 2):
        lo = max(0, i - win)
        hi = min(len(flux), i + win + 1)
        loc_mean = sum(flux[lo:hi]) / (hi - lo)
        thr = max(0.24, loc_mean * 2.1)
        if flux[i] >= thr and flux[i] >= flux[i - 1] and flux[i] >= flux[i + 1]:
            if not peaks or (i - peaks[-1]) >= min_gap:
                peaks.append(i)
            elif flux[i] > flux[peaks[-1]]:
                peaks[-1] = i

    beat_frames = sorted({int(round(pk * hop_s * fps)) for pk in peaks})
    bar_frames = beat_frames[::4]

    # Autocorrelation BPM estimation across 60..200 BPM (lag 30..100 at 100 Hz)
    mean_f = sum(flux) / len(flux)
    centered = [v - mean_f for v in flux]
    var = sum(v * v for v in centered) or 1e-9
    best_lag = 50
    best_corr = -1.0
    corrs: dict[int, float] = {}
    for lag in range(30, min(101, len(centered) // 2)):
        c = 0.0
        n = len(centered) - lag
        for i in range(n):
            c += centered[i] * centered[i + lag]
        score = c / max(1e-9, var)
        corrs[lag] = score
        if score > best_corr:
            best_corr = score
            best_lag = lag

    # Prefer double-time / standard tempo in [85..155] BPM if within 92% of harmonic peak
    bpm = 60.0 / (best_lag * hop_s)
    if bpm < 80 and int(round(best_lag / 2)) in corrs and corrs[int(round(best_lag / 2))] >= best_corr * 0.9:
        best_lag = int(round(best_lag / 2))
        best_corr = corrs[best_lag]
        bpm = 60.0 / (best_lag * hop_s)

    return {
        "beat_frames": beat_frames,
        "bar_frames": bar_frames,
        "estimated_bpm": round(bpm, 1) if best_corr > 0.12 else None,
        "bpm_confidence": round(max(0.0, min(1.0, best_corr)), 3),
    }


def _apply_two_pass_loudnorm(
    in_wav: Path,
    out_wav: Path,
    target_lufs: float,
    true_peak: float,
    lra: float,
    total_dur: float,
    sr: int,
    two_pass: bool = True,
) -> dict[str, Any]:
    base_params = f"I={target_lufs:.1f}:TP={true_peak:.1f}:LRA={lra:.1f}"
    target_samples = max(1, int(round(total_dur * sr)))
    exact_tail = f"aresample={sr},apad=whole_len={target_samples},atrim=end_sample={target_samples},asetpts=PTS-STARTPTS"
    if two_pass:
        p1 = subprocess.run(
            [FFMPEG, "-hide_banner", "-i", str(in_wav), "-af", f"loudnorm={base_params}:print_format=json", "-f", "null", "-"],
            capture_output=True,
            text=True,
        )
        m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", p1.stderr or "")
        if m:
            try:
                stats = json.loads(m.group(0))
                inp_i = float(stats.get("input_i", -99.0))
                if math.isfinite(inp_i) and inp_i > -65.0:
                    fc2 = (
                        f"loudnorm={base_params}"
                        f":measured_I={stats['input_i']}"
                        f":measured_TP={stats['input_tp']}"
                        f":measured_LRA={stats['input_lra']}"
                        f":measured_thresh={stats['input_thresh']}"
                        f":offset={stats['target_offset']}"
                        f":linear=true:dual_mono=true,{exact_tail}"
                    )
                    subprocess.run(
                        [FFMPEG, "-v", "error", "-y", "-i", str(in_wav), "-af", fc2, "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2", str(out_wav)],
                        check=True,
                    )
                    return {
                        "loudnorm_mode": "two_pass_linear",
                        "measured_input_i": round(inp_i, 2),
                        "measured_input_tp": round(float(stats.get("input_tp", -99.0)), 2),
                    }
            except (ValueError, KeyError, subprocess.CalledProcessError):
                pass

    subprocess.run(
        [FFMPEG, "-v", "error", "-y", "-i", str(in_wav), "-af", f"loudnorm={base_params},{exact_tail}", "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2", str(out_wav)],
        check=True,
    )
    return {"loudnorm_mode": "single_pass_fallback" if two_pass else "single_pass"}


def video_stream_md5(mp4_path: str | Path) -> str:
    proc = subprocess.run(
        [FFMPEG, "-v", "error", "-i", str(mp4_path), "-map", "0:v:0", "-c", "copy", "-f", "md5", "-"],
        capture_output=True,
        text=True,
        check=True,
    )
    m = re.search(r"MD5=([0-9a-fA-F]+)", proc.stdout or "")
    return m.group(1).lower() if m else (proc.stdout or "").strip()


def remux_video_with_audio(
    video_mp4: str | Path,
    audio_wav: str | Path,
    output_mp4: str | Path,
    audio_bitrate: str = "192k",
) -> dict[str, Any]:
    """Audio-only fast-path: stream-copy video untouched and mux new AAC audio."""
    v_in = Path(video_mp4)
    a_in = Path(audio_wav)
    out = Path(output_mp4)
    out.parent.mkdir(parents=True, exist_ok=True)
    md5_before = video_stream_md5(v_in)
    v_probe = subprocess.run(
        [FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "csv=p=0", str(v_in)],
        capture_output=True, text=True, check=True,
    )
    v_dur = float((v_probe.stdout or "").strip() or 0.0)
    if v_dur <= 0.0:
        f_probe = subprocess.run(
            [FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(v_in)],
            capture_output=True, text=True, check=True,
        )
        v_dur = float((f_probe.stdout or "").strip() or 0.0)
    cmd = [
        FFMPEG, "-v", "error", "-y",
        "-i", str(v_in), "-i", str(a_in),
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy",
    ]
    if v_dur > 0.0:
        v_samples = max(1, int(round(v_dur * 48000)))
        cmd += ["-af", f"aresample=48000,apad=whole_len={v_samples},atrim=end_sample={v_samples},asetpts=PTS-STARTPTS"]
    cmd += ["-c:a", "aac", "-b:a", audio_bitrate, "-ar", "48000", "-movflags", "+faststart", str(out)]
    subprocess.run(cmd, check=True)
    md5_after = video_stream_md5(out)
    return {
        "audio_only_remux": True,
        "video_stream_md5_before": md5_before,
        "video_stream_md5_after": md5_after,
        "video_stream_md5_preserved": md5_before == md5_after,
        "frames_rendered": 0,
        "output_mp4": str(out),
        "output_bytes": out.stat().st_size,
    }


def mix_audio_tracks(
    audio_tracks: list[dict[str, Any]],
    fps: float,
    total_frames: int,
    library_dir: str,
    output_wav: str,
    output_qc: str | None = None,
    master_audio: dict[str, Any] | None = None,
    audio_cache_dir: str | None = None,
) -> dict[str, Any]:
    total_dur = max(0.05, total_frames / float(fps))
    out_path = Path(output_wav)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    if not audio_tracks:
        qc = {
            "has_audio": False,
            "track_count": 0,
            "duration_s": round(total_dur, 4),
            "ducked_tracks": [],
            "mean_volume_db": -91.0,
            "max_volume_db": -91.0,
            "clipping_detected": False,
            "silent_duration_s": round(total_dur, 3),
        }
        if output_qc:
            Path(output_qc).write_text(json.dumps(qc, indent=2), encoding="utf-8")
        return qc

    ma = master_audio or {}
    target_lufs = float(ma.get("normalize_lufs", audio_tracks[0].get("normalize_lufs", -16.0)))
    target_lufs = max(-35.0, min(-8.0, target_lufs))
    true_peak = max(-6.0, min(-0.5, float(ma.get("true_peak_db", -1.5))))
    lra = max(1.0, min(20.0, float(ma.get("lra", 11.0))))
    two_pass = bool(ma.get("two_pass_loudnorm", True))
    sr = int(ma.get("sample_rate", SAMPLE_RATE))

    # Phase 11H: Content-addressed audio mix + beat-analysis cache
    _ac_key = None
    _ac_wav = None
    _ac_qc = None
    if audio_cache_dir:
        import hashlib as _ahl, shutil as _ash
        _asset_hashes = {}
        for _tr in audio_tracks:
            _asrc = str(_tr.get("asset_src") or "")
            if _asrc and not _is_synth_source(_asrc):
                try:
                    _ap = _resolve_safe_asset(_asrc, library_dir)
                    if _ap.is_file():
                        _asset_hashes[_asrc] = _ahl.sha256(_ap.read_bytes()).hexdigest()
                except Exception:
                    _asset_hashes[_asrc] = "missing"
        _ac_payload = json.dumps(
            {"tracks": audio_tracks, "master": ma, "fps": fps, "frames": total_frames, "assets": _asset_hashes},
            sort_keys=True, default=str,
        ).encode("utf-8")
        _ac_key = _ahl.sha256(_ac_payload).hexdigest()[:24]
        _ac_dir = Path(audio_cache_dir)
        _ac_dir.mkdir(parents=True, exist_ok=True)
        _ac_wav = _ac_dir / f"aud_{_ac_key}.wav"
        _ac_qc = _ac_dir / f"aud_{_ac_key}.json"
        if _ac_wav.is_file() and _ac_qc.is_file():
            try:
                _cached_qc = json.loads(_ac_qc.read_text(encoding="utf-8"))
                if _ahl.sha256(_ac_wav.read_bytes()).hexdigest() == _cached_qc.get("_cache_wav_sha256"):
                    _ash.copy2(_ac_wav, out_path)
                    _cached_qc["output_wav"] = str(out_path)
                    _cached_qc["audio_cache_hit"] = True
                    _cached_qc["audio_cache_key"] = _ac_key
                    if output_qc:
                        Path(output_qc).write_text(json.dumps(_cached_qc, indent=2), encoding="utf-8")
                    return _cached_qc
            except Exception:
                pass

    with tempfile.TemporaryDirectory(prefix="v5_aud_") as td:
        tdir = Path(td)
        raw_clips: dict[str, tuple[Path, float, int]] = {}
        stem_paths: dict[str, Path] = {}
        tts_generated_tracks: list[str] = []
        generated_word_count = 0
        generated_sentence_count = 0
        crossfaded_pairs: list[dict[str, Any]] = []
        consumed_by_crossfade: set[str] = set()
        track_by_id: dict[str, dict[str, Any]] = {}

        for idx, tr in enumerate(audio_tracks):
            tid = str(tr.get("track_id") or f"trk_{idx}")
            track_by_id[tid] = tr
            cw = tdir / f"raw_{idx:02d}.wav"
            tmeta, clip_dur, sf = _render_raw_clip_wav(tr, fps, library_dir, cw, sr=sr)
            raw_clips[tid] = (cw, clip_dur, sf)
            if tmeta.get("tts_generated"):
                tts_generated_tracks.append(tid)
                generated_word_count += len(tmeta.get("word_timestamps") or [])
                generated_sentence_count += len(tmeta.get("sentence_timestamps") or [])

        # Handle explicit `crossfade_from` pairs using real FFmpeg `acrossfade`
        for idx, tr in enumerate(audio_tracks):
            tid = str(tr.get("track_id") or f"trk_{idx}")
            cf_from = tr.get("crossfade_from")
            cf_frames = int(tr.get("crossfade_frames", 0) or 0)
            if cf_from and cf_from in raw_clips and cf_from != tid and cf_frames > 0:
                wav_a, dur_a, sf_a = raw_clips[cf_from]
                wav_b, dur_b, sf_b = raw_clips[tid]
                d_sec = max(0.02, min(cf_frames / fps, dur_a * 0.85, dur_b * 0.85))
                xf_clip = tdir / f"xf_{idx:02d}.wav"
                subprocess.run(
                    [
                        FFMPEG, "-v", "error", "-y",
                        "-i", str(wav_a), "-i", str(wav_b),
                        "-filter_complex", f"[0:a][1:a]acrossfade=d={d_sec:.4f}:c1=tri:c2=tri[out]",
                        "-map", "[out]", "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2",
                        str(xf_clip),
                    ],
                    check=True,
                )
                placed = tdir / f"stem_xf_{idx:02d}.wav"
                _place_on_timeline(xf_clip, min(sf_a, sf_b), fps, total_dur, placed, sr=sr)
                stem_paths[tid] = placed
                consumed_by_crossfade.add(cf_from)
                crossfaded_pairs.append({"from": cf_from, "to": tid, "duration_s": round(d_sec, 4)})

        # Also handle sequential tracks sharing the same `bus_id` when the later track has `crossfade_frames > 0`
        bus_groups: dict[str, list[dict[str, Any]]] = {}
        for idx, tr in enumerate(audio_tracks):
            tid = str(tr.get("track_id") or f"trk_{idx}")
            bid = tr.get("bus_id")
            if bid and tid not in consumed_by_crossfade and tid not in stem_paths:
                bus_groups.setdefault(str(bid), []).append(tr)
        for bid, grp in bus_groups.items():
            if len(grp) < 2:
                continue
            grp_sorted = sorted(grp, key=lambda x: int(x.get("start_frame", 0)))
            if any(int(x.get("crossfade_frames", 0) or 0) > 0 for x in grp_sorted[1:]):
                cur_wav, cur_dur, cur_sf = raw_clips[str(grp_sorted[0]["track_id"])]
                for gi, next_tr in enumerate(grp_sorted[1:], start=1):
                    ntid = str(next_tr["track_id"])
                    cf_f = int(next_tr.get("crossfade_frames", 0) or 0)
                    nw, nd, nsf = raw_clips[ntid]
                    if cf_f > 0:
                        d_sec = max(0.02, min(cf_f / fps, cur_dur * 0.85, nd * 0.85))
                        merged = tdir / f"bus_{bid}_{gi}.wav"
                        subprocess.run(
                            [
                                FFMPEG, "-v", "error", "-y",
                                "-i", str(cur_wav), "-i", str(nw),
                                "-filter_complex", f"[0:a][1:a]acrossfade=d={d_sec:.4f}:c1=tri:c2=tri[out]",
                                "-map", "[out]", "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2",
                                str(merged),
                            ],
                            check=True,
                        )
                        crossfaded_pairs.append({"bus_id": bid, "from": str(grp_sorted[gi - 1]["track_id"]), "to": ntid, "duration_s": round(d_sec, 4)})
                        cur_wav, cur_dur, cur_sf = merged, max(0.02, cur_dur + nd - d_sec), min(cur_sf, nsf)
                        consumed_by_crossfade.add(str(grp_sorted[gi - 1]["track_id"]))
                    else:
                        consumed_by_crossfade.add(str(grp_sorted[gi - 1]["track_id"]))
                last_tid = str(grp_sorted[-1]["track_id"])
                placed = tdir / f"stem_bus_{bid}.wav"
                _place_on_timeline(cur_wav, cur_sf, fps, total_dur, placed, sr=sr)
                stem_paths[last_tid] = placed

        # Place all remaining standalone stems on the timeline
        for idx, tr in enumerate(audio_tracks):
            tid = str(tr.get("track_id") or f"trk_{idx}")
            if tid in consumed_by_crossfade or tid in stem_paths:
                continue
            cw, _, sf = raw_clips[tid]
            placed = tdir / f"stem_{idx:02d}.wav"
            _place_on_timeline(cw, sf, fps, total_dur, placed, sr=sr)
            stem_paths[tid] = placed

        # Pre-duck music beat / BPM analysis
        music_beats: dict[str, Any] = {}
        total_beat_markers = 0
        for idx, tr in enumerate(audio_tracks):
            tid = str(tr.get("track_id") or f"trk_{idx}")
            if tr.get("kind") == "music" and tid in stem_paths:
                binfo = analyze_music_beats(stem_paths[tid], fps)
                music_beats[tid] = binfo
                total_beat_markers += len(binfo.get("beat_frames") or [])
            else:
                total_beat_markers += len(tr.get("beat_frames") or [])

        # Apply lookahead sidechain ducking
        ducked_ids: list[str] = []
        final_stems: list[Path] = []
        track_metrics: dict[str, dict[str, Any]] = {}
        vo_ids = [t_id for t_id, t_obj in track_by_id.items() if t_obj.get("kind") == "voiceover" and t_id in stem_paths]
        for tid, stem in stem_paths.items():
            tr = track_by_id[tid]
            raw_duck = tr.get("duck_under")
            auto_duck_enabled = bool(tr.get("auto_duck_voiceover", True))
            auto_ducked = False
            if raw_duck is not None:
                duck_refs = [r for r in raw_duck if r in stem_paths and r != tid]
            elif tr.get("kind") == "music" and auto_duck_enabled and vo_ids:
                duck_refs = [r for r in vo_ids if r != tid]
                auto_ducked = bool(duck_refs)
            else:
                duck_refs = []
            if duck_refs:
                duck_db = max(-40.0, min(-1.0, float(tr.get("duck_db", -11.0))))
                atk_ms = max(5.0, min(500.0, float(tr.get("duck_attack_ms", 35.0))))
                rel_ms = max(50.0, min(2000.0, float(tr.get("duck_release_ms", 420.0))))
                la_ms = max(0.0, min(300.0, float(tr.get("duck_lookahead_ms", 80.0))))
                la_s = la_ms / 1000.0
                ratio = max(2.0, min(20.0, round(abs(duck_db) * 0.9, 2)))
                threshold = max(0.003, min(0.2, 10 ** ((duck_db - 18.0) / 20.0)))
                sc_key = tdir / f"sckey_{tid}.wav"
                if len(duck_refs) == 1:
                    sc_input = stem_paths[duck_refs[0]]
                else:
                    sc_args = []
                    for dr in duck_refs:
                        sc_args += ["-i", str(stem_paths[dr])]
                    sc_filter = f"amix=inputs={len(duck_refs)}:duration=first:normalize=0"
                    subprocess.run([FFMPEG, "-v", "error", "-y", *sc_args, "-filter_complex", sc_filter, "-c:a", "pcm_s16le", str(sc_key)], check=True)
                    sc_input = sc_key
                ducked_wav = tdir / f"ducked_{tid}.wav"
                if la_ms >= 1.0:
                    d_int = int(round(la_ms))
                    fc = (
                        f"[0:a]adelay={d_int}|{d_int},apad=whole_dur={total_dur + la_s:.4f},atrim=0:{total_dur + la_s:.4f}[main];"
                        f"[1:a]aformat=sample_rates={sr}:channel_layouts=stereo,apad=whole_dur={total_dur + la_s:.4f},atrim=0:{total_dur + la_s:.4f}[key];"
                        f"[main][key]sidechaincompress=threshold={threshold:.4f}:ratio={ratio:.2f}:attack={atk_ms:.1f}:release={rel_ms:.1f}:makeup=1,"
                        f"atrim=start={la_s:.4f}:end={la_s + total_dur:.4f},asetpts=PTS-STARTPTS[out]"
                    )
                else:
                    fc = (
                        f"[0:a]asplit=1[main];"
                        f"[1:a]aformat=sample_rates={sr}:channel_layouts=stereo[key];"
                        f"[main][key]sidechaincompress=threshold={threshold:.4f}:ratio={ratio:.2f}:attack={atk_ms:.1f}:release={rel_ms:.1f}:makeup=1[out]"
                    )
                subprocess.run([
                    FFMPEG, "-v", "error", "-y",
                    "-i", str(stem), "-i", str(sc_input),
                    "-filter_complex", fc, "-map", "[out]",
                    "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2",
                    str(ducked_wav),
                ], check=True)
                pre_qc = _measure_audio_qc(stem)
                post_qc = _measure_audio_qc(ducked_wav)
                track_metrics[tid] = {
                    "kind": tr.get("kind"),
                    "ducked": True,
                    "auto_ducked": auto_ducked,
                    "duck_under": duck_refs,
                    "duck_attack_ms": atk_ms,
                    "duck_release_ms": rel_ms,
                    "duck_lookahead_ms": la_ms,
                    "pre_duck_mean_db": pre_qc["mean_volume_db"],
                    "post_duck_mean_db": post_qc["mean_volume_db"],
                    "duck_attenuation_db": round(pre_qc["mean_volume_db"] - post_qc["mean_volume_db"], 2),
                }
                ducked_ids.append(tid)
                final_stems.append(ducked_wav)
            else:
                tq = _measure_audio_qc(stem)
                track_metrics[tid] = {"kind": tr.get("kind"), "ducked": False, "mean_volume_db": tq["mean_volume_db"], "pan": float(tr.get("pan", 0.0) or 0.0)}
                final_stems.append(stem)

        # Sum stems into pre-master WAV, then run two-pass linear loudnorm
        pre_master = tdir / "pre_master.wav"
        mix_args: list[str] = []
        for s in final_stems:
            mix_args += ["-i", str(s)]
        if len(final_stems) == 1:
            fc = f"[0:a]atrim=0:{total_dur:.4f},asetpts=PTS-STARTPTS[out]"
        else:
            inputs = "".join(f"[{i}:a]" for i in range(len(final_stems)))
            fc = f"{inputs}amix=inputs={len(final_stems)}:duration=first:normalize=0,atrim=0:{total_dur:.4f},asetpts=PTS-STARTPTS[out]"
        subprocess.run([
            FFMPEG, "-v", "error", "-y",
            *mix_args, "-filter_complex", fc, "-map", "[out]",
            "-c:a", "pcm_s16le", "-ar", str(sr), "-ac", "2",
            str(pre_master),
        ], check=True)

        ln_meta = _apply_two_pass_loudnorm(pre_master, out_path, target_lufs, true_peak, lra, total_dur, sr=sr, two_pass=two_pass)

    qc = _measure_audio_qc(out_path)
    qc.update({
        "has_audio": True,
        "track_count": len(audio_tracks),
        "duration_s": round(total_dur, 4),
        "target_lufs": target_lufs,
        "true_peak_db": true_peak,
        **ln_meta,
        "ducked_tracks": ducked_ids,
        "crossfaded_pairs": crossfaded_pairs,
        "tts_generated_tracks": tts_generated_tracks,
        "track_metrics": track_metrics,
        "music_beats": music_beats,
        "sync_metadata": {
            "word_timestamp_count": sum(len(t.get("word_timestamps") or []) for t in audio_tracks) + generated_word_count,
            "sentence_timestamp_count": sum(len(t.get("sentence_timestamps") or []) for t in audio_tracks) + generated_sentence_count,
            "beat_marker_count": total_beat_markers,
        },
        "output_wav": str(out_path),
    })
    qc["audio_cache_hit"] = False
    if _ac_wav is not None and _ac_qc is not None and out_path.is_file():
        import hashlib as _ahl2, shutil as _ash2
        try:
            _ash2.copy2(out_path, _ac_wav)
            qc["_cache_wav_sha256"] = _ahl2.sha256(_ac_wav.read_bytes()).hexdigest()
            qc["audio_cache_key"] = _ac_key
            _ac_qc.write_text(json.dumps(qc, indent=2), encoding="utf-8")
        except Exception:
            pass
    if output_qc:
        Path(output_qc).write_text(json.dumps(qc, indent=2), encoding="utf-8")
    return qc


def main() -> int:
    if len(sys.argv) == 5 and sys.argv[1] == "--prepare-tts":
        tl = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
        res = prepare_tts_portable(tl, sys.argv[4])
        Path(sys.argv[3]).write_text(json.dumps(res["timeline"], indent=2), encoding="utf-8")
        print(json.dumps({"bundled_audio_files": res["bundled_audio_files"], "generated": res["generated"]}))
        return 0
    if len(sys.argv) == 5 and sys.argv[1] == "--remux-video":
        in_mp4 = sys.argv[2]
        bundle = json.loads(Path(sys.argv[3]).read_text(encoding="utf-8"))
        out_mp4 = sys.argv[4]
        with tempfile.TemporaryDirectory(prefix="v5_remux_") as td:
            wav = Path(td) / "mix.wav"
            qc = mix_audio_tracks(
                audio_tracks=bundle.get("audio_tracks") or [],
                fps=float(bundle.get("fps", 30)),
                total_frames=int(bundle.get("total_frames", 90)),
                library_dir=str(bundle.get("library_dir") or "/data/spikes/studio/library"),
                output_wav=str(wav),
                output_qc=bundle.get("output_qc"),
                master_audio=bundle.get("master_audio"),
            )
            rmx = remux_video_with_audio(in_mp4, wav, out_mp4)
        print(json.dumps({"audio_qc": qc, "remux": rmx}))
        return 0
    if len(sys.argv) != 2:
        print("usage: audio_mix.py <bundle.json> | --prepare-tts <in.json> <out.json> <assets_dir> | --remux-video <in.mp4> <bundle.json> <out.mp4>", file=sys.stderr)
        return 2
    bundle = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    qc = mix_audio_tracks(
        audio_tracks=bundle.get("audio_tracks") or [],
        fps=float(bundle.get("fps", 30)),
        total_frames=int(bundle.get("total_frames", 90)),
        library_dir=str(bundle.get("library_dir") or "/data/spikes/studio/library"),
        output_wav=str(bundle["output_wav"]),
        output_qc=bundle.get("output_qc"),
        master_audio=bundle.get("master_audio"),
    )
    print(json.dumps(qc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
