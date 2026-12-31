"""Colab GPU worker script generator, NVIDIA/EGL verification, and telemetry parsers."""

from __future__ import annotations

import json
import textwrap
import inspect
from . import egl_select
from typing import Any

SOFTWARE_RENDERER_MARKERS = (
    "llvmpipe",
    "softpipe",
    "swrast",
    "swiftshader",
    "mesa offscreen",
    "gdi generic",
)


class HardwareAccelerationError(RuntimeError):
    """Raised when NVIDIA GPU or hardware OpenGL/EGL acceleration is unavailable."""


def verify_nvidia_egl_info(
    nvidia_smi_output: str,
    gl_vendor: str,
    gl_renderer: str,
    gl_version: str = "",
) -> dict[str, str]:
    """Validate real NVIDIA GPU presence and reject any software OpenGL fallback."""
    smi_clean = (nvidia_smi_output or "").strip()
    if not smi_clean or "failed" in smi_clean.lower() or "not found" in smi_clean.lower():
        raise HardwareAccelerationError(
            f"NVIDIA GPU not detected via nvidia-smi: {smi_clean or 'empty output'}"
        )

    vendor_l = (gl_vendor or "").lower()
    renderer_l = (gl_renderer or "").lower()
    combined = f"{vendor_l} {renderer_l}"

    for marker in SOFTWARE_RENDERER_MARKERS:
        if marker in combined:
            raise HardwareAccelerationError(
                f"Software OpenGL fallback detected ('{marker}' in GL_VENDOR='{gl_vendor}', GL_RENDERER='{gl_renderer}')"
            )

    if "nvidia" not in combined:
        raise HardwareAccelerationError(
            f"Expected NVIDIA hardware OpenGL renderer, got GL_VENDOR='{gl_vendor}', GL_RENDERER='{gl_renderer}'"
        )

    gpu_name = smi_clean.splitlines()[0].split(",")[0].strip()
    return {
        "gpu_name": gpu_name,
        "nvidia_smi": smi_clean,
        "gl_vendor": gl_vendor,
        "gl_renderer": gl_renderer,
        "gl_version": gl_version,
    }


def parse_nvidia_smi_telemetry_line(line: str) -> dict[str, float] | None:
    """Parse one `nvidia-smi --query-gpu=utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits` line."""
    parts = [p.strip() for p in (line or "").strip().split(",")]
    if len(parts) < 5:
        return None
    keys = ("gpu_util_pct", "mem_util_pct", "vram_used_mib", "vram_total_mib", "gpu_temp_c")
    parsed: dict[str, float] = {}
    for k, raw in zip(keys, parts[:5]):
        if not raw or raw.upper() in ("[N/A]", "N/A", "ERR!"):
            continue
        try:
            parsed[k] = float(raw)
        except ValueError:
            continue
    return parsed if parsed else None


def summarize_gpu_telemetry(samples: list[dict[str, float]]) -> dict[str, Any]:
    """Aggregate GPU utilization and VRAM samples collected during rendering."""
    if not samples:
        return {"sample_count": 0}

    def _vals(key: str) -> list[float]:
        return [float(s[key]) for s in samples if key in s]

    out: dict[str, Any] = {"sample_count": len(samples)}
    for key in ("gpu_util_pct", "mem_util_pct", "vram_used_mib"):
        vals = _vals(key)
        if vals:
            out[f"{key}_avg"] = round(sum(vals) / len(vals), 2)
            out[f"{key}_max"] = round(max(vals), 2)
    total_vals = _vals("vram_total_mib")
    if total_vals:
        out["vram_total_mib"] = round(max(total_vals), 2)
    temp_vals = _vals("gpu_temp_c")
    if temp_vals:
        out["gpu_temp_c_max"] = round(max(temp_vals), 2)
    return out


def build_remote_worker_script(
    job_id: str,
    transfer_mode: str,
    expected_frames: int,
    max_job_seconds: int,
    retrieval_timeout_s: int = 120,
    heartbeat_interval_s: int = 10,
    drive_root_folder: str = "ColabVideoStudioV4",
    drive_access_token: str | None = None,
    auto_unassign: bool = True,
) -> str:
    """Build a self-contained Colab Python runner with 10s heartbeats, streaming, EGL & telemetry."""
    cfg = {
        "job_id": job_id,
        "transfer_mode": transfer_mode,
        "expected_frames": expected_frames,
        "max_job_seconds": max_job_seconds,
        "retrieval_timeout_s": retrieval_timeout_s,
        "heartbeat_interval_s": heartbeat_interval_s,
        "drive_root_folder": drive_root_folder,
        "drive_access_token": drive_access_token or "",
        "auto_unassign": auto_unassign,
    }
    cfg_json = json.dumps(cfg)

    return textwrap.dedent(
        f"""
        import datetime as dt
        import hashlib
        import json
        import os
        import pathlib
        import re
        import shutil
        import subprocess
        import sys
        import tarfile
        import threading
        import time
        from collections import deque

        JOB_CFG = json.loads({cfg_json!r})
        JOB_ID = JOB_CFG["job_id"]
        START_MONO = time.monotonic()
        CURRENT_STAGE = "INIT"
        JUPYTER_CWD = pathlib.Path.cwd()

        _REDACT_PATTERNS = (
            re.compile(r"(Bearer\\s+)[A-Za-z0-9._\\-+/=]+", re.IGNORECASE),
            re.compile(r"(X-Colab-Runtime-Proxy-Token:\\s*)[A-Za-z0-9._\\-+/=]+", re.IGNORECASE),
            re.compile(r"(access_token=)[^&\\s\\x22\\x27]+"),
            re.compile(r"\\bya29\\.[A-Za-z0-9._\\-]+"),
            re.compile(r"\\b1//[A-Za-z0-9._\\-]+"),
        )

        def sanitize(text):
            out = str(text)
            for pat in _REDACT_PATTERNS:
                out = pat.sub(r"\\1<REDACTED>" if pat.groups else "<REDACTED>", out)
            return out

        def ts_utc():
            return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        def log(stage, msg):
            global CURRENT_STAGE
            CURRENT_STAGE = stage
            clean_msg = sanitize(msg)
            print(f"[{{ts_utc()}}] [STAGE:{{stage}}] [{{JOB_ID}}] {{clean_msg}}", flush=True)
            write_worker_status("RUNNING", stage, clean_msg)

        def resolve_job_base():
            cwd_base = JUPYTER_CWD / f"v4_job_{{JOB_ID}}"
            content_base = pathlib.Path(f"/content/v4_job_{{JOB_ID}}")
            if JOB_CFG["transfer_mode"] == "jupyter":
                if (cwd_base / "inputs.tar.gz").exists():
                    return cwd_base
                if (content_base / "inputs.tar.gz").exists():
                    return content_base
                return cwd_base
            return content_base if pathlib.Path("/content").is_dir() else cwd_base

        JOB_BASE = resolve_job_base()
        WORK_DIR = (pathlib.Path("/content") if pathlib.Path("/content").is_dir() else JUPYTER_CWD) / f"v4_work_{{JOB_ID}}"
        OUT_STAGE = JOB_BASE / "out"
        OUT_STAGE.mkdir(parents=True, exist_ok=True)
        WORKER_STATUS_PATH = OUT_STAGE / "worker_status.json"
        BOOTSTRAP_PATH = WORK_DIR.parent / f"_colab_egl_bootstrap_{{JOB_ID}}.py"
        ACTIVE_PROCS = []
        WATCHDOG_FIRED = False
        HEARTBEAT_COUNT = 0
        _STATUS_LOCK = threading.Lock()

        def write_worker_status(state, stage=None, detail="", extra=None):
            payload = {{
                "job_id": JOB_ID,
                "state": state,
                "stage": stage or CURRENT_STAGE,
                "pid": os.getpid(),
                "elapsed_s": round(time.monotonic() - START_MONO, 3),
                "heartbeat_count": HEARTBEAT_COUNT,
                "updated_at": ts_utc(),
                "detail": sanitize(detail) if detail else "",
            }}
            if extra:
                payload["extra"] = extra
            try:
                with _STATUS_LOCK:
                    OUT_STAGE.mkdir(parents=True, exist_ok=True)
                    tmp = WORKER_STATUS_PATH.parent / f".worker_status_{{os.getpid()}}_{{threading.get_ident()}}.tmp"
                    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
                    os.replace(tmp, WORKER_STATUS_PATH)
            except Exception:
                pass

        hb_stop = threading.Event()
        def heartbeat_loop():
            global HEARTBEAT_COUNT
            interval = max(1, int(JOB_CFG.get("heartbeat_interval_s", 10)))
            while not hb_stop.wait(interval):
                HEARTBEAT_COUNT += 1
                elapsed = int(time.monotonic() - START_MONO)
                print(
                    f"[{{ts_utc()}}] [HEARTBEAT] [{{JOB_ID}}] stage={{CURRENT_STAGE}} elapsed={{elapsed}}s",
                    flush=True,
                )
                write_worker_status("RUNNING", CURRENT_STAGE, f"heartbeat #{{HEARTBEAT_COUNT}}")

        def unassign_runtime():
            if not JOB_CFG.get("auto_unassign", True):
                return
            try:
                from google.colab import runtime as colab_runtime
                log("CLEANUP", "Calling google.colab.runtime.unassign() to release GPU")
                colab_runtime.unassign()
            except Exception as exc:
                log("CLEANUP", f"Warning: runtime.unassign() raised {{type(exc).__name__}}: {{exc}}")

        def watchdog_timeout():
            global WATCHDOG_FIRED
            WATCHDOG_FIRED = True
            log("CLEANUP", f"HARD TIMEOUT after {{JOB_CFG['max_job_seconds']}}s — killing child processes and unassigning GPU")
            for p in list(ACTIVE_PROCS):
                try:
                    if p.poll() is None:
                        p.kill()
                except Exception:
                    pass
            unassign_runtime()

        def retrieval_timeout_unassign():
            log(
                "CLEANUP",
                f"EMERGENCY RETRIEVAL TIMEOUT after {{JOB_CFG['retrieval_timeout_s']}}s "
                "— InstaBox did not delete runtime after Jupyter stage; forcing unassign()",
            )
            unassign_runtime()

        def run_cmd(cmd, stage, cwd=None, env=None, timeout=None):
            tail = deque(maxlen=30)
            p = subprocess.Popen(
                cmd,
                cwd=cwd,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
            ACTIVE_PROCS.append(p)

            def _drain():
                assert p.stdout is not None
                for raw_line in p.stdout:
                    clean = sanitize(raw_line.rstrip("\\r\\n"))
                    if clean:
                        tail.append(clean)
                        print(f"[{{ts_utc()}}] [{{stage}}] {{clean}}", flush=True)

            drainer = threading.Thread(target=_drain, daemon=True)
            drainer.start()
            try:
                rc = p.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
                drainer.join(timeout=2)
                raise TimeoutError(f"Command timed out: {{cmd}}")
            finally:
                if p in ACTIVE_PROCS:
                    ACTIVE_PROCS.remove(p)
            drainer.join(timeout=5)
            if rc != 0:
                snippet = " | ".join(tail)
                raise RuntimeError(f"Command exited {{rc}}: {{cmd}} :: {{snippet}}")

        def sha256_file(path):
            h = hashlib.sha256()
            with open(path, "rb") as f:
                while True:
                    b = f.read(1048576)
                    if not b:
                        break
                    h.update(b)
            return h.hexdigest()

        def md5_file(path):
            h = hashlib.md5()
            with open(path, "rb") as f:
                while True:
                    b = f.read(1048576)
                    if not b:
                        break
                    h.update(b)
            return h.hexdigest()

        def sample_gpu_telemetry_once():
            try:
                r = subprocess.run(
                    [
                        "nvidia-smi",
                        "--query-gpu=utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu",
                        "--format=csv,noheader,nounits",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                if r.returncode != 0 or not r.stdout.strip():
                    return None
                parts = [p.strip() for p in r.stdout.strip().splitlines()[0].split(",")]
                if len(parts) < 5:
                    return None
                keys = ("gpu_util_pct", "mem_util_pct", "vram_used_mib", "vram_total_mib", "gpu_temp_c")
                sample = {{}}
                for k, raw in zip(keys, parts[:5]):
                    if raw and raw.upper() not in ("[N/A]", "N/A", "ERR!"):
                        try:
                            sample[k] = float(raw)
                        except ValueError:
                            pass
                return sample if sample else None
            except Exception:
                return None

        def summarize_telemetry(samples):
            if not samples:
                return {{"sample_count": 0}}
            out = {{"sample_count": len(samples)}}
            for key in ("gpu_util_pct", "mem_util_pct", "vram_used_mib"):
                vals = [s[key] for s in samples if key in s]
                if vals:
                    out[f"{{key}}_avg"] = round(sum(vals) / len(vals), 2)
                    out[f"{{key}}_max"] = round(max(vals), 2)
            totals = [s["vram_total_mib"] for s in samples if "vram_total_mib" in s]
            if totals:
                out["vram_total_mib"] = round(max(totals), 2)
            temps = [s["gpu_temp_c"] for s in samples if "gpu_temp_c" in s]
            if temps:
                out["gpu_temp_c_max"] = round(max(temps), 2)
            return out

        def ensure_dependencies_and_egl():
            log("DEPENDENCY_INSTALL", "Checking NVIDIA GPU via nvidia-smi")
            smi = subprocess.run(
                ["nvidia-smi", "--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"],
                capture_output=True,
                text=True,
            )
            if smi.returncode != 0 or not smi.stdout.strip():
                raise RuntimeError(f"nvidia-smi check failed: {{smi.stderr or smi.stdout}}")
            smi_out = smi.stdout.strip()
            gpu_name = smi_out.splitlines()[0].split(",")[0].strip()
            log("DEPENDENCY_INSTALL", f"Detected GPU: {{smi_out}}")

            if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
                log("DEPENDENCY_INSTALL", "Installing ffmpeg/libegl1 via apt-get")
                run_cmd(["apt-get", "update", "-qq"], "DEPENDENCY_INSTALL")
                run_cmd(["apt-get", "install", "-y", "-qq", "ffmpeg", "libegl1", "libgles2"], "DEPENDENCY_INSTALL")

            needed = []
            for mod, pkg in [
                ("glcontext", "glcontext==3.2.0"),
                ("moderngl", "moderngl==5.13.0"),
                ("numpy", "numpy"),
                ("PIL", "pillow"),
                ("trimesh", "trimesh==5.2.5"),
                ("requests", "requests"),
            ]:
                try:
                    __import__(mod)
                except ImportError:
                    needed.append(pkg)
            if needed:
                log("DEPENDENCY_INSTALL", f"Installing Python packages via pip: {{needed}}")
                run_cmd([sys.executable, "-m", "pip", "install", "-q", *needed], "DEPENDENCY_INSTALL")
            else:
                log("DEPENDENCY_INSTALL", "All V4 Python dependencies already installed")

            # Ensure HarfBuzz/libraqm shaping is available for Devanagari (Hindi/Marathi) typography
            try:
                from PIL import features as _pil_features
                if not _pil_features.check("raqm"):
                    log("DEPENDENCY_INSTALL", "PIL raqm missing; installing libraqm0 via apt-get")
                    run_cmd(["apt-get", "update", "-qq"], "DEPENDENCY_INSTALL")
                    run_cmd(["apt-get", "install", "-y", "-qq", "libraqm0", "libfribidi0", "libharfbuzz0b"], "DEPENDENCY_INSTALL")
                else:
                    log("DEPENDENCY_INSTALL", "PIL raqm (HarfBuzz Devanagari shaping) already enabled")
            except Exception as _raqm_exc:
                log("DEPENDENCY_INSTALL", f"raqm check warning: {{_raqm_exc}}")

            log("EGL_INIT", "Initializing headless NVIDIA EGL ModernGL context")
            global egl_choice, egl_tmp
            import tempfile
            egl_tmp = tempfile.TemporaryDirectory(prefix="studio-egl-")
            egl_choice = egl_helpers["select"](pathlib.Path(egl_tmp.name), log, smi_out.splitlines()[0].split(",")[1].strip())
            info = egl_choice[0]
            vendor = str(info.get("GL_VENDOR", ""))
            renderer = str(info.get("GL_RENDERER", ""))
            version = str(info.get("GL_VERSION", ""))
            combined = f"{{vendor}} {{renderer}}".lower()
            for marker in {list(SOFTWARE_RENDERER_MARKERS)!r}:
                if marker in combined:
                    raise RuntimeError(f"Software OpenGL fallback detected: {{vendor}} / {{renderer}}")
            if "nvidia" not in combined:
                raise RuntimeError(f"Expected NVIDIA OpenGL renderer, got {{vendor}} / {{renderer}}")
            log("EGL_INIT", f"Verified hardware EGL OpenGL: {{vendor}} | {{renderer}} | {{version}}")
            return {{
                "gpu_name": gpu_name,
                "nvidia_smi": smi_out,
                "gl_vendor": vendor,
                "gl_renderer": renderer,
                "gl_version": version,
                "hardware_accelerated": True,
            }}

        def drive_headers():
            tok = JOB_CFG.get("drive_access_token")
            if not tok:
                raise RuntimeError("Missing Drive access token in worker payload")
            return {{"Authorization": f"Bearer {{tok}}"}}

        def drive_find(requests_mod, name, parent_id=None, is_folder=None):
            esc = name.replace("'", "\\\\'")
            clauses = [f"name = '{{esc}}'", "trashed = false"]
            if parent_id:
                clauses.append(f"'{{parent_id}}' in parents")
            if is_folder is True:
                clauses.append("mimeType = 'application/vnd.google-apps.folder'")
            elif is_folder is False:
                clauses.append("mimeType != 'application/vnd.google-apps.folder'")
            r = requests_mod.get(
                "https://www.googleapis.com/drive/v3/files",
                headers=drive_headers(),
                params={{"q": " and ".join(clauses), "fields": "files(id,name,size,md5Checksum)", "pageSize": 10}},
                timeout=30,
            )
            r.raise_for_status()
            files = r.json().get("files", [])
            return files[0] if files else None

        def drive_ensure_folder(requests_mod, name, parent_id=None):
            hit = drive_find(requests_mod, name, parent_id=parent_id, is_folder=True)
            if hit:
                return hit["id"]
            meta = {{"name": name, "mimeType": "application/vnd.google-apps.folder"}}
            if parent_id:
                meta["parents"] = [parent_id]
            r = requests_mod.post(
                "https://www.googleapis.com/drive/v3/files",
                headers={{**drive_headers(), "Content-Type": "application/json"}},
                params={{"fields": "id"}},
                json=meta,
                timeout=30,
            )
            r.raise_for_status()
            return r.json()["id"]

        def drive_download(requests_mod, meta, dest_path):
            r = requests_mod.get(
                f"https://www.googleapis.com/drive/v3/files/{{meta['id']}}",
                headers=drive_headers(),
                params={{"alt": "media"}},
                stream=True,
                timeout=120,
            )
            r.raise_for_status()
            with open(dest_path, "wb") as f:
                for chunk in r.iter_content(1048576):
                    if chunk:
                        f.write(chunk)
            if meta.get("md5Checksum") and md5_file(dest_path) != meta["md5Checksum"]:
                raise RuntimeError(f"Drive download MD5 mismatch for {{dest_path.name}}")

        def drive_upload(requests_mod, local_path, folder_id):
            size = local_path.stat().st_size
            local_md5 = md5_file(local_path)
            existing = drive_find(requests_mod, local_path.name, parent_id=folder_id, is_folder=False)
            if existing:
                method = "PATCH"
                url = f"https://www.googleapis.com/upload/drive/v3/files/{{existing['id']}}"
                meta = {{"name": local_path.name}}
            else:
                method = "POST"
                url = "https://www.googleapis.com/upload/drive/v3/files"
                meta = {{"name": local_path.name, "parents": [folder_id]}}
            init = requests_mod.request(
                method,
                url,
                headers={{**drive_headers(), "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": str(size)}},
                params={{"uploadType": "resumable", "fields": "id,name,size,md5Checksum"}},
                json=meta,
                timeout=30,
            )
            init.raise_for_status()
            upload_uri = init.headers["Location"]
            uploaded = None
            chunk_sz = 8 * 1024 * 1024
            if size == 0:
                r = requests_mod.put(upload_uri, headers={{"Content-Length": "0", "Content-Range": "bytes */0"}}, timeout=60)
                r.raise_for_status()
                uploaded = r.json()
            else:
                with open(local_path, "rb") as f:
                    off = 0
                    while off < size:
                        chunk = f.read(chunk_sz)
                        end = off + len(chunk) - 1
                        r = requests_mod.put(
                            upload_uri,
                            headers={{"Content-Length": str(len(chunk)), "Content-Range": f"bytes {{off}}-{{end}}/{{size}}"}},
                            data=chunk,
                            timeout=120,
                        )
                        if r.status_code in (200, 201):
                            uploaded = r.json()
                        elif r.status_code != 308:
                            r.raise_for_status()
                        off += len(chunk)
            if not uploaded or uploaded.get("md5Checksum") != local_md5 or int(uploaded.get("size", -1)) != size:
                raise RuntimeError(f"Drive upload verification failed for {{local_path.name}}")

        def fetch_and_unpack_inputs():
            log("INPUT_TRANSFER", f"Fetching and verifying inputs in {{JOB_BASE}}")
            JOB_BASE.mkdir(parents=True, exist_ok=True)
            archive_path = JOB_BASE / "inputs.tar.gz"
            sha_path = JOB_BASE / "inputs.sha256"

            if JOB_CFG["transfer_mode"] == "drive":
                import requests as req_mod
                root_id = drive_find(req_mod, JOB_CFG["drive_root_folder"], is_folder=True)
                job_fid = drive_find(req_mod, JOB_ID, parent_id=root_id["id"], is_folder=True)
                in_fid = drive_find(req_mod, "in", parent_id=job_fid["id"], is_folder=True)
                arc_meta = drive_find(req_mod, "inputs.tar.gz", parent_id=in_fid["id"], is_folder=False)
                sha_meta = drive_find(req_mod, "inputs.sha256", parent_id=in_fid["id"], is_folder=False)
                if not arc_meta or not sha_meta:
                    raise RuntimeError("Missing inputs.tar.gz or inputs.sha256 in Drive staging folder")
                drive_download(req_mod, arc_meta, archive_path)
                drive_download(req_mod, sha_meta, sha_path)
            else:
                if not archive_path.is_file() or not sha_path.is_file():
                    raise RuntimeError(f"Missing Jupyter-staged inputs under {{JOB_BASE}}")

            expected_sha = sha_path.read_text(encoding="utf-8").strip().split()[0].lower()
            actual_sha = sha256_file(archive_path)
            if actual_sha != expected_sha:
                raise RuntimeError(f"Input archive SHA-256 mismatch: expected {{expected_sha}}, got {{actual_sha}}")
            log("INPUT_TRANSFER", f"Verified inputs.tar.gz SHA-256: {{actual_sha}}")

            if WORK_DIR.exists():
                shutil.rmtree(WORK_DIR)
            WORK_DIR.mkdir(parents=True, exist_ok=True)
            with tarfile.open(archive_path, "r:gz") as tf:
                tf.extractall(WORK_DIR)
            # finish.sh sources env.sh. Keep the worker's Python and FFmpeg paths.
            with (WORK_DIR / "env.sh").open("x", encoding="utf-8") as shim:
                shim.write("export OMP_NUM_THREADS=1\\npython() {{ command " + __import__("shlex").quote(sys.executable) + ' "$@"; }}\\n')


        egl_source = {inspect.getsource(egl_select)!r}
        egl_helpers = {{}}
        exec(egl_source, egl_helpers)

        def write_egl_bootstrap():
            BOOTSTRAP_PATH.write_text(
                egl_source + "\\nimport runpy, moderngl\\n"
                + "install_hook(moderngl, %d, %r)\\n" % (egl_choice[1], egl_choice[0]["GL_RENDERER"])
                + "sys.path.insert(0, os.getcwd())\\n"
                + "sys.argv = sys.argv[1:]\\n"
                + "runpy.run_path(sys.argv[0], run_name='__main__')\\n",
                encoding="utf-8",
            )

        def run_v4_pipeline(hw_info, setup_time_s):
            write_egl_bootstrap()
            env = dict(os.environ)
            if egl_choice[2]:
                env["__EGL_VENDOR_LIBRARY_FILENAMES"] = egl_choice[2]
            if egl_choice[2] == str(pathlib.Path(egl_tmp.name) / "egl-private.json"):
                private = str(pathlib.Path(egl_tmp.name) / "usr/lib/x86_64-linux-gnu")
                env["LD_LIBRARY_PATH"] = private + (":" + env["LD_LIBRARY_PATH"] if env.get("LD_LIBRARY_PATH") else "")
            log("EGL_INIT", f"Selected NVIDIA EGL device {{egl_choice[1]}}")
            env["PYTHONPATH"] = f"{{WORK_DIR}}:{{env.get('PYTHONPATH', '')}}"

            telemetry_samples = []
            tel_stop = threading.Event()
            def _tel_loop():
                s0 = sample_gpu_telemetry_once()
                if s0:
                    telemetry_samples.append(s0)
                while not tel_stop.wait(1.0):
                    s = sample_gpu_telemetry_once()
                    if s:
                        telemetry_samples.append(s)

            log("RENDER", "Starting V4 run.py (NVIDIA EGL GPU render) + GPU telemetry sampler")
            tel_thread = threading.Thread(target=_tel_loop, daemon=True)
            tel_thread.start()
            t_render0 = time.monotonic()
            try:
                run_cmd([sys.executable, str(BOOTSTRAP_PATH), "run.py", "board.json"], "RENDER", cwd=str(WORK_DIR), env=env)
            finally:
                tel_stop.set()
                tel_thread.join(timeout=2)
                s_end = sample_gpu_telemetry_once()
                if s_end:
                    telemetry_samples.append(s_end)
            render_time_s = round(time.monotonic() - t_render0, 3)
            gpu_telemetry = summarize_telemetry(telemetry_samples)
            log("RENDER", f"Render complete in {{render_time_s}}s | GPU telemetry: {{json.dumps(gpu_telemetry)}}")

            log("ENCODE_MUX", "Running encode/mux step")
            t_mix0 = time.monotonic()
            board_engine = json.loads((WORK_DIR / "board.json").read_text()).get("engine")
            dynamic = board_engine == "scene3d"
            v5_unified = board_engine == "v5_unified"
            if v5_unified:
                log("ENCODE_MUX", "v5_unified: master.mp4 already mixed & encoded by v5_colab_runner.py")
            elif dynamic:
                run_cmd(["ffmpeg","-v","error","-y","-f","concat","-safe","1","-i","render/list.txt","-c:v","copy","render/master.mp4"], "ENCODE_MUX", cwd=str(WORK_DIR), env=env)
            else:
                run_cmd([sys.executable, "mix.py", "board.json"], "ENCODE_MUX", cwd=str(WORK_DIR), env=env)
                run_cmd(["bash", "finish.sh", "board.json"], "ENCODE_MUX", cwd=str(WORK_DIR), env=env)
            mix_mux_time_s = round(time.monotonic() - t_mix0, 3)

            master = WORK_DIR / "render" / "master.mp4"
            if not master.is_file() or master.stat().st_size == 0:
                raise RuntimeError("Render completed without producing non-empty render/master.mp4")

            log("QC_VERIFY", "Validating master.mp4 with ffprobe & ffmpeg decode check")
            t_qc0 = time.monotonic()
            probe_raw = subprocess.check_output(
                ["ffprobe", "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", str(master)],
                text=True,
            )
            probe = json.loads(probe_raw)
            streams = probe.get("streams", [])
            v_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
            a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
            if not v_stream or (not dynamic and not v5_unified and not a_stream):
                raise RuntimeError("master.mp4 missing expected video or audio stream")
            nb_frames = int(v_stream.get("nb_read_frames") or v_stream.get("nb_frames") or 0)
            if nb_frames != JOB_CFG["expected_frames"]:
                raise RuntimeError(f"Frame count mismatch: expected {{JOB_CFG['expected_frames']}}, got {{nb_frames}}")
            run_cmd(["ffmpeg", "-v", "error", "-xerror", "-i", str(master), "-f", "null", "-"], "QC_VERIFY")
            qc_time_s = round(time.monotonic() - t_qc0, 3)

            log("OUTPUT_TRANSFER", f"Staging outputs and SHA-256 manifest in {{OUT_STAGE}}")
            OUT_STAGE.mkdir(parents=True, exist_ok=True)
            out_master = OUT_STAGE / "master.mp4"
            shutil.copy2(master, out_master)
            out_sha = sha256_file(out_master)
            (OUT_STAGE / "output.sha256").write_text(f"{{out_sha}}  master.mp4\\n", encoding="utf-8")
            if dynamic:
                probe["scene_tracks"] = json.loads((WORK_DIR / "render/tracks.json").read_text())
                probe_raw = json.dumps(probe, allow_nan=False)
            elif v5_unified:
                for k_name, f_name in (("v5_tracks", "tracks.json"), ("v5_qc", "qc_report.json"), ("segment_manifest", "segment_manifest.json"), ("v5_frame_hashes", "frame_hashes.json")):
                    fp = WORK_DIR / "render" / f_name
                    if fp.is_file():
                        probe[k_name] = json.loads(fp.read_text(encoding="utf-8"))
                for extra_name in ("storyboard.jpg", "plate_3d.mp4", "segments_cache.tar"):
                    ep = WORK_DIR / "render" / extra_name
                    if ep.is_file():
                        shutil.copy2(ep, OUT_STAGE / extra_name)
                probe_raw = json.dumps(probe, allow_nan=False)
            (OUT_STAGE / "probe.json").write_text(probe_raw, encoding="utf-8")
            captions = WORK_DIR / "render" / "captions.srt"
            if captions.is_file():
                shutil.copy2(captions, OUT_STAGE / "captions.srt")

            render_fps = round(nb_frames / max(render_time_s, 1e-6), 3)
            status_obj = {{
                "job_id": JOB_ID,
                "status": "completed",
                "setup_time_s": round(setup_time_s, 3),
                "render_time_s": render_time_s,
                "render_fps": render_fps,
                "mix_mux_time_s": mix_mux_time_s,
                "qc_time_s": qc_time_s,
                "hardware": hw_info,
                "gpu_telemetry": gpu_telemetry,
                "output_verification": {{
                    "width": int(v_stream.get("width", 0)),
                    "height": int(v_stream.get("height", 0)),
                    "codec_video": v_stream.get("codec_name"),
                    "codec_audio": (a_stream or {{}}).get("codec_name"),
                    "frame_count": nb_frames,
                    "expected_frames": JOB_CFG["expected_frames"],
                    "duration_s": round(float((probe.get("format") or {{}}).get("duration") or 0.0), 3),
                    "master_mp4_bytes": out_master.stat().st_size,
                    "decode_check_passed": True,
                    "output_sha256": out_sha,
                }},
            }}
            (OUT_STAGE / "status.json").write_text(json.dumps(status_obj, indent=2), encoding="utf-8")

            if JOB_CFG["transfer_mode"] == "drive":
                import requests as req_mod
                root_id = drive_ensure_folder(req_mod, JOB_CFG["drive_root_folder"])
                job_fid = drive_ensure_folder(req_mod, JOB_ID, parent_id=root_id)
                out_fid = drive_ensure_folder(req_mod, "out", parent_id=job_fid)
                for p in sorted(OUT_STAGE.iterdir()):
                    if p.is_file():
                        drive_upload(req_mod, p, out_fid)
                log("OUTPUT_TRANSFER", "Uploaded and MD5-verified all outputs on Google Drive")

            print("COLAB_RESULT_JSON:" + json.dumps(status_obj), flush=True)

        write_worker_status("STARTED", "INIT", "Worker initialized")
        hb_thread = threading.Thread(target=heartbeat_loop, daemon=True)
        hb_thread.start()
        timer = threading.Timer(JOB_CFG["max_job_seconds"], watchdog_timeout)
        timer.daemon = True
        timer.start()
        render_succeeded = False
        try:
            t_setup0 = time.monotonic()
            hw_info = ensure_dependencies_and_egl()
            fetch_and_unpack_inputs()
            setup_time_s = time.monotonic() - t_setup0
            run_v4_pipeline(hw_info, setup_time_s)
            render_succeeded = True
            write_worker_status("COMPLETED", "OUTPUT_TRANSFER", "Pipeline completed and verified")
        except Exception as exc:
            write_worker_status("FAILED", "CLEANUP", f"{{type(exc).__name__}}: {{exc}}")
            log("CLEANUP", f"ERROR: {{type(exc).__name__}}: {{exc}}")
            raise
        finally:
            timer.cancel()
            if "egl_tmp" in globals():
                try: egl_tmp.cleanup()
                except OSError: log("CLEANUP", "Temporary EGL directory cleanup incomplete")
            hb_stop.set()
            hb_thread.join(timeout=2)
            JOB_CFG["drive_access_token"] = ""
            if not render_succeeded or JOB_CFG["transfer_mode"] == "drive":
                unassign_runtime()
            elif JOB_CFG.get("auto_unassign", True):
                ret_timer = threading.Timer(JOB_CFG["retrieval_timeout_s"], retrieval_timeout_unassign)
                ret_timer.daemon = True
                ret_timer.start()
                log(
                    "CLEANUP",
                    f"Jupyter transfer mode: outputs staged in {{OUT_STAGE}}; awaiting InstaBox download & SHA-256 verification "
                    f"(emergency retrieval watchdog armed for {{JOB_CFG['retrieval_timeout_s']}}s)",
                )
        """
    ).strip() + "\n"
