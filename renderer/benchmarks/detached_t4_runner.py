#!/data/video-studio/colab_render/.venv/bin/python
"""Detached live Colab T4 runner with persistent job IDs and independent cleanup watchdog.

Prevents MCP RPC timeouts or client disconnects from leaving unmanaged Colab GPU runtimes.
Always enforces a hard wall-clock deadline (max 600s) and cleans up any runtime created
by the job (detected via both OwnedRuntimeRegistry and pre/post /v1beta/runtimes diff).
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import secrets
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

COLAB_RENDER_ROOT = Path("/data/video-studio/colab_render")
STAGING_ROOT = Path("/data/spikes/studio-v5-staging")
ADC_PATH = Path("/data/state/secrets/colab_adc.json")
OWNED_RUNTIMES_PATH = Path("/data/state/colab_render/owned_runtimes.json")
QUOTA_PROJECT_ID = "gen-lang-client-0494742047"
NODE_BIN = "/usr/local/bin/node"
MAX_ALLOWED_TIMEOUT_S = 600
VALID_SHOWCASES = {"showcase_a", "showcase_b", "showcase_c"}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _lock_path_for(job_file: Path) -> Path:
    return job_file.with_suffix(".lock")


def atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, sort_keys=False)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def read_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def update_job_json(job_file: Path, updates: dict[str, Any]) -> dict[str, Any]:
    lock_path = _lock_path_for(job_file)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            data = read_json(job_file) if job_file.exists() else {}
            data.update(updates)
            atomic_write_json(job_file, data)
            return data
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def is_pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.exists():
        try:
            content = stat_path.read_text(encoding="utf-8")
            rparen = content.rfind(")")
            if rparen != -1:
                state = content[rparen + 2 : rparen + 3]
                if state == "Z":
                    return False
            return True
        except OSError:
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def kill_process_group(pgid: int | None, grace_s: float = 5.0) -> list[str]:
    actions: list[str] = []
    if not pgid or pgid <= 0:
        return actions
    try:
        os.killpg(pgid, signal.SIGTERM)
        actions.append(f"SIGTERM pgid={pgid}")
    except ProcessLookupError:
        actions.append(f"pgid={pgid} already gone")
        return actions
    except Exception as exc:
        actions.append(f"SIGTERM error: {type(exc).__name__}: {exc}")
    deadline = time.monotonic() + grace_s
    while time.monotonic() < deadline:
        if not is_pid_alive(pgid):
            return actions
        time.sleep(0.25)
    try:
        os.killpg(pgid, signal.SIGKILL)
        actions.append(f"SIGKILL pgid={pgid}")
    except ProcessLookupError:
        pass
    except Exception as exc:
        actions.append(f"SIGKILL error: {type(exc).__name__}: {exc}")
    return actions


def _build_colab_client():
    if str(COLAB_RENDER_ROOT) not in sys.path:
        sys.path.insert(0, str(COLAB_RENDER_ROOT))
    from colab_render.colab_api import ColabApiClient, OwnedRuntimeRegistry
    from colab_render.credentials import ADCTokenManager

    tm = ADCTokenManager(
        adc_path=ADC_PATH,
        quota_project_id=QUOTA_PROJECT_ID,
    )
    client = ColabApiClient(token_manager=tm)
    registry = OwnedRuntimeRegistry(OWNED_RUNTIMES_PATH)
    return client, registry


def _redact_msg(msg: str) -> str:
    if str(COLAB_RENDER_ROOT) not in sys.path:
        sys.path.insert(0, str(COLAB_RENDER_ROOT))
    try:
        from colab_render.credentials import redact_text

        return redact_text(msg)
    except Exception:
        return msg[:500]


def cleanup_job_runtimes(
    *,
    initial_runtimes: list[str],
    started_at_iso: str,
    dry_run: bool,
    log_fn,
) -> dict[str, Any]:
    if dry_run:
        return {
            "watchdog_cleaned_runtimes": [],
            "remaining_colab_runtimes": None,
            "remaining_runtime_names": [],
            "watchdog_cleanup_note": "dry_run_skipped_colab_api",
        }

    cleaned: list[dict[str, Any]] = []
    remaining_names: list[str] = []
    error_msg: str | None = None
    initial_set = set(initial_runtimes)

    try:
        client, registry = _build_colab_client()
        live = client.list_runtimes()
        owned = registry.list_owned()

        targets: set[str] = set()
        for rt in live:
            if rt.name not in initial_set:
                targets.add(rt.name)
            elif rt.name in owned:
                created_at = str(owned[rt.name].get("created_at") or "")
                if created_at and created_at >= started_at_iso:
                    targets.add(rt.name)

        for name in sorted(targets):
            log_fn(f"Deleting Colab runtime: {name}")
            try:
                ok = client.delete_runtime(name, timeout_s=60)
                registry.unregister(name)
                cleaned.append({"name": name, "deleted": bool(ok)})
                log_fn(f"Delete result for {name}: {ok}")
            except Exception as exc:
                safe_err = _redact_msg(f"{type(exc).__name__}: {exc}")
                cleaned.append({"name": name, "deleted": False, "error": safe_err})
                log_fn(f"Delete FAILED for {name}: {safe_err}")

        remaining = client.list_runtimes()
        if remaining and cleaned:
            time.sleep(3.0)
            remaining = client.list_runtimes()
        remaining_names = [rt.name for rt in remaining]
    except Exception as exc:
        error_msg = _redact_msg(f"{type(exc).__name__}: {exc}")
        log_fn(f"Cleanup error: {error_msg}")

    return {
        "watchdog_cleaned_runtimes": cleaned,
        "remaining_colab_runtimes": len(remaining_names) if error_msg is None else None,
        "remaining_runtime_names": remaining_names,
        "watchdog_error": error_msg,
    }


def tail_lines(path: Path, max_lines: int = 20) -> list[str]:
    if not path.exists():
        return []
    try:
        data = path.read_text(encoding="utf-8", errors="replace").splitlines()
        return data[-max_lines:]
    except OSError:
        return []


def cmd_worker(args: argparse.Namespace) -> int:
    job_file = Path(args.job_file)
    exit_file = Path(args.exit_file)
    job = read_json(job_file)
    showcase = job["showcase"]
    out_dir = job["out_dir"]
    timeout_s = int(job["timeout_s"])
    dry_run = bool(job.get("dry_run"))

    update_job_json(
        job_file,
        {
            "worker_started_at": utc_now_iso(),
            "worker_pid": os.getpid(),
            "worker_pgid": os.getpgrp(),
        },
    )

    if dry_run:
        cmd = [sys.executable, "-c", f"import time; print('DRY_RUN_WORKER_OK {showcase}'); time.sleep(1.5); print('DRY_RUN_DONE')"]
        env = dict(os.environ)
        env["STUDIO_ALLOW_REAL_GPU"] = "0"
    else:
        cmd = [
            NODE_BIN,
            str(STAGING_ROOT / "benchmarks" / "phase9_showcases.mjs"),
            "--live",
            "--confirm-billable",
            "--only",
            showcase,
            "--out-dir",
            out_dir,
        ]
        env = dict(os.environ)
        env["STUDIO_ALLOW_REAL_GPU"] = "1"
        env["STUDIO_RENDER_BACKEND"] = "colab"
        env["COLAB_MAX_BUDGET_S"] = str(timeout_s)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        cur_path = env.get("PATH", "")
        if "/data/video-studio/bin" not in cur_path:
            env["PATH"] = f"/data/video-studio/bin:{cur_path}"

    print(f"[{utc_now_iso()}] worker starting cmd={cmd} cwd={STAGING_ROOT}", flush=True)
    child = subprocess.Popen(cmd, cwd=str(STAGING_ROOT), env=env)
    update_job_json(job_file, {"child_pid": child.pid})

    def _forward_term(signum: int, _frame: Any) -> None:
        print(f"[{utc_now_iso()}] worker received signal {signum}, forwarding to child pid={child.pid}", flush=True)
        try:
            child.terminate()
        except ProcessLookupError:
            pass

    signal.signal(signal.SIGTERM, _forward_term)
    signal.signal(signal.SIGINT, _forward_term)

    rc = child.wait()
    finished = utc_now_iso()
    atomic_write_json(exit_file, {"exit_code": rc, "finished_at": finished})
    update_job_json(job_file, {"worker_exit_code": rc, "worker_finished_at": finished})
    print(f"[{finished}] worker finished exit_code={rc}", flush=True)
    return rc


def cmd_watchdog(args: argparse.Namespace) -> int:
    job_file = Path(args.job_file)
    exit_file = Path(args.exit_file)

    def log_fn(msg: str) -> None:
        print(f"[{utc_now_iso()}] watchdog: {msg}", flush=True)

    job = read_json(job_file)
    started_ts = float(job["started_ts"])
    timeout_s = int(job["timeout_s"])
    deadline_ts = started_ts + timeout_s
    worker_pid = int(job["worker_pid"])
    worker_pgid = int(job.get("worker_pgid") or worker_pid)
    started_at_iso = str(job["started_at"])
    initial_runtimes = list(job.get("initial_runtimes") or [])
    dry_run = bool(job.get("dry_run"))

    update_job_json(job_file, {"watchdog_pid": os.getpid(), "watchdog_started_at": utc_now_iso()})
    log_fn(f"monitoring job={job['job_id']} worker_pid={worker_pid} pgid={worker_pgid} timeout_s={timeout_s}")

    timed_out = False
    kill_actions: list[str] = []
    last_hb = 0.0

    try:
        while True:
            now = time.time()
            if exit_file.exists():
                log_fn("exit marker observed")
                break
            if not is_pid_alive(worker_pid):
                time.sleep(0.5)
                log_fn("worker pid exited")
                break
            if now >= deadline_ts:
                timed_out = True
                log_fn(f"deadline reached ({timeout_s}s); terminating process group {worker_pgid}")
                kill_actions = kill_process_group(worker_pgid, grace_s=5.0)
                log_fn(f"kill actions: {kill_actions}")
                break
            if now - last_hb >= 10.0:
                last_hb = now
                update_job_json(
                    job_file,
                    {
                        "heartbeat_at": utc_now_iso(),
                        "elapsed_s": round(now - started_ts, 2),
                        "remaining_budget_s": round(max(0.0, deadline_ts - now), 2),
                    },
                )
            time.sleep(2.0)

        if not timed_out and not dry_run:
            time.sleep(2.0)

        cleanup_res = cleanup_job_runtimes(
            initial_runtimes=initial_runtimes,
            started_at_iso=started_at_iso,
            dry_run=dry_run,
            log_fn=log_fn,
        )

        exit_code: int | None = None
        if exit_file.exists():
            try:
                exit_code = int(read_json(exit_file).get("exit_code"))
            except Exception:
                exit_code = None

        if timed_out:
            final_status = "timed_out"
        elif exit_code == 0:
            final_status = "done"
        else:
            final_status = "failed"

        finished_ts = time.time()
        updates: dict[str, Any] = {
            "status": final_status,
            "exit_code": exit_code,
            "timed_out": timed_out,
            "kill_actions": kill_actions,
            "finished_at": utc_now_iso(),
            "elapsed_s": round(finished_ts - started_ts, 2),
            "watchdog_finished": True,
            **cleanup_res,
        }
        update_job_json(job_file, updates)
        log_fn(
            f"finished status={final_status} exit_code={exit_code} "
            f"cleaned={len(cleanup_res.get('watchdog_cleaned_runtimes') or [])} "
            f"remaining={cleanup_res.get('remaining_colab_runtimes')}"
        )
        return 0
    except Exception as exc:
        safe_err = _redact_msg(f"{type(exc).__name__}: {exc}")
        log_fn(f"unexpected watchdog exception: {safe_err}")
        cleanup_res = cleanup_job_runtimes(
            initial_runtimes=initial_runtimes,
            started_at_iso=started_at_iso,
            dry_run=dry_run,
            log_fn=log_fn,
        )
        update_job_json(
            job_file,
            {
                "status": "failed",
                "finished_at": utc_now_iso(),
                "elapsed_s": round(time.time() - started_ts, 2),
                "watchdog_finished": True,
                "watchdog_fatal_error": safe_err,
                **cleanup_res,
            },
        )
        return 1


def cmd_start(args: argparse.Namespace) -> int:
    showcase = args.showcase
    if showcase not in VALID_SHOWCASES:
        print(json.dumps({"error": f"invalid showcase: {showcase}"}), file=sys.stderr)
        return 2
    timeout_s = int(args.timeout)
    if timeout_s < 10 or timeout_s > MAX_ALLOWED_TIMEOUT_S:
        print(json.dumps({"error": f"timeout must be between 10 and {MAX_ALLOWED_TIMEOUT_S}"}), file=sys.stderr)
        return 2

    out_dir = Path(args.out_dir).resolve()
    jobs_dir = out_dir / "jobs"
    jobs_dir.mkdir(parents=True, exist_ok=True)

    initial_runtimes: list[str] = []
    if not args.dry_run:
        client, _ = _build_colab_client()
        initial_runtimes = [rt.name for rt in client.list_runtimes()]

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    job_id = f"p9det-{stamp}-{secrets.token_hex(3)}"
    job_file = jobs_dir / f"{job_id}.json"
    exit_file = jobs_dir / f"{job_id}.exit"
    log_file = jobs_dir / f"{job_id}.log"
    watchdog_log_file = jobs_dir / f"{job_id}.watchdog.log"

    started_ts = time.time()
    started_at = utc_now_iso()
    deadline_at = datetime.fromtimestamp(started_ts + timeout_s, tz=timezone.utc).isoformat()

    record: dict[str, Any] = {
        "job_id": job_id,
        "showcase": showcase,
        "out_dir": str(out_dir),
        "timeout_s": timeout_s,
        "dry_run": bool(args.dry_run),
        "status": "starting",
        "started_at": started_at,
        "started_ts": started_ts,
        "deadline_at": deadline_at,
        "initial_runtimes": initial_runtimes,
        "job_file": str(job_file),
        "exit_file": str(exit_file),
        "log_file": str(log_file),
        "watchdog_log_file": str(watchdog_log_file),
        "worker_pid": None,
        "worker_pgid": None,
        "watchdog_pid": None,
        "watchdog_finished": False,
        "watchdog_cleaned_runtimes": [],
        "remaining_colab_runtimes": None,
        "remaining_runtime_names": [],
    }
    atomic_write_json(job_file, record)

    script_path = str(Path(__file__).resolve())
    with log_file.open("ab") as lf:
        worker_proc = subprocess.Popen(
            [sys.executable, script_path, "_worker", "--job-file", str(job_file), "--exit-file", str(exit_file)],
            stdin=subprocess.DEVNULL,
            stdout=lf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )

    record = update_job_json(
        job_file,
        {
            "status": "running",
            "worker_pid": worker_proc.pid,
            "worker_pgid": worker_proc.pid,
        },
    )

    with watchdog_log_file.open("ab") as wf:
        wd_proc = subprocess.Popen(
            [sys.executable, script_path, "_watchdog", "--job-file", str(job_file), "--exit-file", str(exit_file)],
            stdin=subprocess.DEVNULL,
            stdout=wf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )

    record = update_job_json(job_file, {"watchdog_pid": wd_proc.pid})
    print(json.dumps(record, indent=2))
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    job_file = Path(args.job_file)
    if not job_file.exists():
        print(json.dumps({"error": f"job_file not found: {job_file}"}), file=sys.stderr)
        return 2
    job = read_json(job_file)
    worker_alive = is_pid_alive(job.get("worker_pid"))
    watchdog_alive = is_pid_alive(job.get("watchdog_pid"))
    elapsed_s = job.get("elapsed_s")
    if job.get("status") == "running" and job.get("started_ts"):
        elapsed_s = round(time.time() - float(job["started_ts"]), 2)
    out = {
        **job,
        "worker_alive": worker_alive,
        "watchdog_alive": watchdog_alive,
        "elapsed_s": elapsed_s,
        "log_tail": tail_lines(Path(job["log_file"]), max_lines=20),
        "watchdog_log_tail": tail_lines(Path(job["watchdog_log_file"]), max_lines=10),
    }
    print(json.dumps(out, indent=2))
    return 0


def cmd_cleanup(args: argparse.Namespace) -> int:
    job_file = Path(args.job_file)
    job = read_json(job_file)
    logs: list[str] = []

    def log_fn(msg: str) -> None:
        logs.append(f"[{utc_now_iso()}] {msg}")

    res = cleanup_job_runtimes(
        initial_runtimes=list(job.get("initial_runtimes") or []),
        started_at_iso=str(job.get("started_at") or ""),
        dry_run=bool(job.get("dry_run")),
        log_fn=log_fn,
    )
    print(json.dumps({**res, "logs": logs}, indent=2))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Detached Colab T4 runner with cleanup watchdog")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_start = sub.add_parser("start")
    p_start.add_argument("--showcase", required=True)
    p_start.add_argument("--out-dir", required=True)
    p_start.add_argument("--timeout", type=int, default=600)
    p_start.add_argument("--dry-run", action="store_true")
    p_start.set_defaults(func=cmd_start)

    p_status = sub.add_parser("status")
    p_status.add_argument("--job-file", required=True)
    p_status.set_defaults(func=cmd_status)

    p_cleanup = sub.add_parser("cleanup")
    p_cleanup.add_argument("--job-file", required=True)
    p_cleanup.set_defaults(func=cmd_cleanup)

    p_worker = sub.add_parser("_worker")
    p_worker.add_argument("--job-file", required=True)
    p_worker.add_argument("--exit-file", required=True)
    p_worker.set_defaults(func=cmd_worker)

    p_wd = sub.add_parser("_watchdog")
    p_wd.add_argument("--job-file", required=True)
    p_wd.add_argument("--exit-file", required=True)
    p_wd.set_defaults(func=cmd_watchdog)

    args = parser.parse_args()
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
