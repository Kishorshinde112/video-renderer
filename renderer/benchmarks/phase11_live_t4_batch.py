#!/data/video-studio/colab_render/.venv/bin/python
"""Phase 11 Detached Sequential Live Colab T4 Batch Runner (Reused Runtime, <= 0.50 CU).

Safety guarantees:
- Provisions EXACTLY ONE Tesla T4 runtime (no GPU upgrades, no automatic retries).
- Executes Benchmarks A-F sequentially using a fresh Jupyter kernel per job (`auto_unassign=False`).
- Hard wall-clock runtime cap = 880s (~0.479 CU max at 1.96 CU/hr reference rate < 0.50 CU).
- Pre-job CU check stops cleanly BEFORE exceeding 0.50 CU.
- Independent detached watchdog monitors batch PID + hard deadline + pre/post /v1beta/runtimes diff.
- Always deletes owned runtime in finally: and confirms remaining_colab_runtimes == 0.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

COLAB_RENDER_ROOT = Path("/data/video-studio/colab_render")
ADC_PATH = Path("/data/state/secrets/colab_adc.json")
OWNED_RUNTIMES_PATH = Path("/data/state/colab_render/owned_runtimes.json")
QUOTA_PROJECT_ID = "gen-lang-client-0494742047"
V4_DIR = Path("/data/video-studio/v4")
STAGING_DIR = Path("/data/state/colab_render/staging")
T4_CU_PER_SEC = 1.96 / 3600.0
BUDGET_CAP_CU = 0.50
MAX_PER_JOB_S = 600
HARD_RUNTIME_WALL_S = 880  # 880 * 1.96 / 3600 = 0.4791 CU < 0.50 CU

sys.path.insert(0, str(COLAB_RENDER_ROOT))
from colab_render.colab_api import ColabApiClient, OwnedRuntimeRegistry
from colab_render.credentials import ADCTokenManager, redact_text
from colab_render.jupyter_client import ColabJupyterClient
from colab_render.packager import package_v4_job
from colab_render.remote_worker import build_remote_worker_script
from colab_render.transfer import JupyterTransfer


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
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


def update_state(state_path: Path, updates: dict[str, Any]) -> dict[str, Any]:
    lock_p = state_path.with_suffix(".lock")
    lock_p.parent.mkdir(parents=True, exist_ok=True)
    with lock_p.open("a+", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            cur = json.loads(state_path.read_text("utf-8")) if state_path.exists() else {}
            cur.update(updates)
            atomic_write_json(state_path, cur)
            return cur
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def build_client():
    tm = ADCTokenManager(adc_path=ADC_PATH, quota_project_id=QUOTA_PROJECT_ID)
    return ColabApiClient(token_manager=tm), OwnedRuntimeRegistry(OWNED_RUNTIMES_PATH)


def is_pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    sp = Path(f"/proc/{pid}/stat")
    if sp.exists():
        try:
            txt = sp.read_text("utf-8")
            rp = txt.rfind(")")
            if rp != -1 and txt[rp + 2 : rp + 3] == "Z":
                return False
            return True
        except OSError:
            return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def cleanup_new_runtimes(client: ColabApiClient, registry: OwnedRuntimeRegistry, initial: list[str], known_name: str | None) -> dict[str, Any]:
    init_set = set(initial)
    deleted: list[str] = []
    errors: list[str] = []
    try:
        live = [r.name for r in client.list_runtimes()]
    except Exception as exc:
        return {"deleted": deleted, "errors": [f"list_runtimes: {redact_text(str(exc))}"], "remaining": None}

    targets = [n for n in live if (n not in init_set) or (known_name and n == known_name) or registry.is_owned(n)]
    for name in targets:
        try:
            ok = client.delete_runtime(name, timeout_s=60)
            if ok:
                deleted.append(name)
                registry.unregister(name)
        except Exception as exc:
            errors.append(f"{name}: {redact_text(str(exc))}")

    remaining: list[str] = []
    for _ in range(6):
        try:
            remaining = [r.name for r in client.list_runtimes()]
            if not any((n not in init_set) or (known_name and n == known_name) for n in remaining):
                break
        except Exception:
            pass
        time.sleep(2.0)
    return {"deleted": deleted, "errors": errors, "remaining": remaining, "remaining_count": len(remaining)}


def _extract_remote_result(stdout: str) -> dict[str, Any] | None:
    for line in reversed((stdout or "").splitlines()):
        s = line.strip()
        if s.startswith("COLAB_RESULT_JSON:"):
            try:
                return json.loads(s.split("COLAB_RESULT_JSON:", 1)[1].strip())
            except Exception:
                continue
    return None


def run_watchdog(state_path: Path, batch_pid: int, hard_timeout_s: int) -> int:
    client, registry = build_client()
    t0 = time.monotonic()
    while True:
        time.sleep(2.0)
        st = json.loads(state_path.read_text("utf-8")) if state_path.exists() else {}
        if st.get("status") in ("done", "failed"):
            # Double-check zero leaked runtimes
            cl = cleanup_new_runtimes(client, registry, st.get("initial_runtimes") or [], st.get("runtime_name"))
            update_state(state_path, {
                "watchdog_finished": True,
                "watchdog_finished_at": utc_now(),
                "watchdog_cleanup": cl,
                "remaining_colab_runtimes": cl.get("remaining_count"),
            })
            return 0
        elapsed = time.monotonic() - t0
        dead = not is_pid_alive(batch_pid)
        over = elapsed >= hard_timeout_s
        if dead or over:
            reason = "hard_budget_timeout" if over else "batch_pid_exited_without_done"
            if over and not dead:
                try:
                    os.kill(batch_pid, signal.SIGTERM)
                except OSError:
                    pass
                time.sleep(3.0)
            cl = cleanup_new_runtimes(client, registry, st.get("initial_runtimes") or [], st.get("runtime_name"))
            update_state(state_path, {
                "status": st.get("status") if st.get("status") in ("done", "failed") else "failed",
                "watchdog_triggered": reason,
                "watchdog_finished": True,
                "watchdog_finished_at": utc_now(),
                "watchdog_cleanup": cl,
                "remaining_colab_runtimes": cl.get("remaining_count"),
            })
            return 0


def run_batch(manifest_path: Path, out_root: Path, state_path: Path, log_path: Path) -> int:
    manifest = json.loads(manifest_path.read_text("utf-8"))
    benchmarks = manifest["benchmarks"]
    total_est_cu = float(manifest["total_estimated_cu"])
    assert len(benchmarks) <= 6, f"Too many jobs: {len(benchmarks)}"
    if total_est_cu > BUDGET_CAP_CU:
        raise RuntimeError(f"Pre-start estimated CU ({total_est_cu}) exceeds budget cap ({BUDGET_CAP_CU})")

    client, registry = build_client()
    initial_runtimes = [r.name for r in client.list_runtimes()]
    out_root.mkdir(parents=True, exist_ok=True)
    log_fh = log_path.open("a", encoding="utf-8", buffering=1)

    def log(msg: str) -> None:
        line = f"[{utc_now()}] {redact_text(msg)}"
        print(line, flush=True)
        log_fh.write(line + "\n")
        log_fh.flush()

    batch_id = f"p11live-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(3)}"
    update_state(state_path, {
        "batch_id": batch_id,
        "status": "starting",
        "pid": os.getpid(),
        "started_at": utc_now(),
        "initial_runtimes": initial_runtimes,
        "runtime_name": None,
        "budget_cap_cu": BUDGET_CAP_CU,
        "hard_runtime_wall_s": HARD_RUNTIME_WALL_S,
        "pre_start_estimated_total_cu": total_est_cu,
        "jobs": [],
        "watchdog_finished": False,
    })

    # Spawn independent detached watchdog
    wd = subprocess.Popen(
        [sys.executable, __file__, "--watchdog", "--state", str(state_path), "--batch-pid", str(os.getpid()), "--hard-timeout", str(HARD_RUNTIME_WALL_S + 45)],
        start_new_session=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
    )
    update_state(state_path, {"watchdog_pid": wd.pid})
    log(f"Started batch {batch_id} (watchdog pid={wd.pid}, est_cu={total_est_cu:.5f}, cap={BUDGET_CAP_CU})")

    runtime = None
    t_rt0 = None
    job_results: list[dict[str, Any]] = []
    budget_stopped = False

    def _sig_handler(signum, _frame):
        raise KeyboardInterrupt(f"signal {signum}")

    signal.signal(signal.SIGTERM, _sig_handler)
    signal.signal(signal.SIGINT, _sig_handler)

    try:
        # Provision EXACTLY ONE T4 runtime (no retries, no GPU upgrades)
        t_prov0 = time.monotonic()
        runtime_spec = {"variant": "VARIANT_GPU", "accelerator": "T4", "shape": "SHAPE_STANDARD"}
        log("Provisioning SINGLE reused Tesla T4 runtime (t4_only=True, no_retry=True)...")
        runtime = client.create_runtime(runtime_spec=runtime_spec, timeout_s=180, allow_retry=False)
        t_rt0 = time.monotonic()
        prov_s = round(t_rt0 - t_prov0, 3)
        actual_acc = str((runtime.runtime_spec or {}).get("accelerator", "")).upper()
        if actual_acc and actual_acc != "T4":
            raise RuntimeError(f"GPU mismatch: requested T4, got {actual_acc}")
        registry.register(runtime.name, job_id=batch_id, gpu="T4")
        update_state(state_path, {"status": "running", "runtime_name": runtime.name, "provision_time_s": prov_s})
        log(f"Provisioned {runtime.name} (acc={actual_acc or 'T4'}) in {prov_s}s")

        if runtime.connection_info is None:
            runtime = client.get_runtime(runtime.name)
        jupyter = ColabJupyterClient(
            connection=runtime.connection_info,
            refresh_connection_fn=lambda: client.get_runtime(runtime.name).connection_info,
        )

        for idx, bm in enumerate(benchmarks):
            bid = bm["id"]
            est_job_cu = float(bm.get("estimated_cu", 0.04))
            elapsed_rt_s = time.monotonic() - t_rt0
            elapsed_cu = elapsed_rt_s * T4_CU_PER_SEC
            rem_wall_s = HARD_RUNTIME_WALL_S - elapsed_rt_s
            log(f"--- Job {idx+1}/{len(benchmarks)}: {bid} (elapsed_rt={elapsed_rt_s:.1f}s, elapsed_cu={elapsed_cu:.5f}, est_next={est_job_cu:.5f}, rem_wall={rem_wall_s:.1f}s) ---")

            if elapsed_cu + est_job_cu > BUDGET_CAP_CU or rem_wall_s < 65:
                log(f"BUDGET GUARD: Stopping before {bid} to stay within {BUDGET_CAP_CU} CU cap.")
                budget_stopped = True
                job_results.append({"id": bid, "status": "skipped_budget_guard", "elapsed_cu_at_check": round(elapsed_cu, 5)})
                update_state(state_path, {"jobs": job_results, "budget_stopped": True})
                break

            job_id = f"p11_{bid}_{secrets.token_hex(3)}"
            job_out = out_root / bid
            if job_out.exists():
                shutil.rmtree(job_out)
            job_out.mkdir(parents=True, exist_ok=True)
            t_job0 = time.monotonic()
            kernel_id = None
            jrec: dict[str, Any] = {"id": bid, "job_id": job_id, "status": "running", "started_at": utc_now()}

            try:
                # 1. Package tarball on InstaBox
                packaged = package_v4_job(
                    job_id=job_id,
                    board_path=Path(bm["board_path"]),
                    v4_dir=V4_DIR,
                    staging_dir=STAGING_DIR,
                )
                jrec["archive_bytes"] = packaged.archive_bytes
                jrec["expected_frames"] = packaged.total_frames

                # 2. Upload via Jupyter
                t_up0 = time.monotonic()
                transfer = JupyterTransfer()
                transfer.stage_inputs(job_id, packaged.archive_path, packaged.sha256_path)
                transfer.bind_client(jupyter)
                transfer.push_staged_to_runtime(job_id)
                jrec["upload_time_s"] = round(time.monotonic() - t_up0, 3)

                # 3. Fresh kernel per job (prevents state bleed across jobs)
                kernel_id = jupyter.create_kernel("python3")
                job_budget_s = int(max(30, min(MAX_PER_JOB_S, rem_wall_s - 25)))
                worker_code = build_remote_worker_script(
                    job_id=job_id,
                    transfer_mode="jupyter",
                    expected_frames=packaged.total_frames,
                    max_job_seconds=job_budget_s,
                    retrieval_timeout_s=min(120, job_budget_s),
                    heartbeat_interval_s=10,
                    auto_unassign=False,  # Runtime reused across jobs!
                )
                log(f"[{bid}] Executing remote worker (budget={job_budget_s}s, frames={packaged.total_frames})")
                exec_res = jupyter.execute(
                    kernel_id=kernel_id,
                    code=worker_code,
                    timeout_s=job_budget_s,
                    on_stdout=lambda ch: log_fh.write(redact_text(ch)),
                    on_stderr=lambda ch: log_fh.write(redact_text(ch)),
                )
                if exec_res.status != "ok":
                    raise RuntimeError(f"Worker failed ({exec_res.error_name}): {exec_res.error_value}")

                # 4. Retrieve & SHA-256 verify outputs
                t_ret0 = time.monotonic()
                retrieved = transfer.retrieve_outputs(job_id=job_id, output_dir=job_out)
                jrec["transfer_and_verify_time_s"] = round(time.monotonic() - t_ret0, 3)
                jrec["output_sha256"] = retrieved["output_sha256"]
                jrec["master_mp4"] = retrieved["master_mp4"]

                remote_meta = _extract_remote_result(exec_res.stdout)
                if not remote_meta and (job_out / "status.json").is_file():
                    remote_meta = json.loads((job_out / "status.json").read_text("utf-8"))
                remote_meta = remote_meta or {}
                jrec["remote_meta"] = remote_meta
                jrec["total_job_s"] = round(time.monotonic() - t_job0, 3)
                jrec["estimated_cu_job"] = round(jrec["total_job_s"] * T4_CU_PER_SEC, 5)
                jrec["status"] = "ok"
                log(f"[{bid}] COMPLETED in {jrec['total_job_s']}s (est {jrec['estimated_cu_job']:.5f} CU, sha256={jrec['output_sha256'][:12]})")

                # 5. Clean up remote job directory to keep Colab disk tidy
                try:
                    jupyter.execute(
                        kernel_id=kernel_id,
                        code=f"import shutil, pathlib; p = pathlib.Path.cwd() / 'v4_job_{job_id}'; shutil.rmtree(p, ignore_errors=True); print('CLEANED')",
                        timeout_s=20,
                    )
                except Exception:
                    pass
            except Exception as jexc:
                jrec["status"] = "failed"
                jrec["error"] = redact_text(f"{type(jexc).__name__}: {jexc}")
                jrec["total_job_s"] = round(time.monotonic() - t_job0, 3)
                jrec["estimated_cu_job"] = round(jrec["total_job_s"] * T4_CU_PER_SEC, 5)
                log(f"[{bid}] FAILED after {jrec['total_job_s']}s: {jrec['error']}")
                # Check if runtime itself is dead/unreachable; if so break immediately
                if any(k in jrec["error"].lower() for k in ("timeout", "connection", "502", "typeerror")):
                    job_results.append(jrec)
                    update_state(state_path, {"jobs": job_results})
                    break
            finally:
                if kernel_id is not None:
                    try:
                        jupyter.delete_kernel(kernel_id)
                    except Exception:
                        pass
                # Clean local staging tarball immediately to keep /data free space healthy
                shutil.rmtree(STAGING_DIR / job_id, ignore_errors=True)

            job_results.append(jrec)
            update_state(state_path, {"jobs": job_results, "elapsed_runtime_s": round(time.monotonic() - t_rt0, 3), "elapsed_estimated_cu": round((time.monotonic() - t_rt0) * T4_CU_PER_SEC, 5)})

        rt_elapsed = round(time.monotonic() - t_rt0, 3) if t_rt0 else 0.0
        total_cu = round(rt_elapsed * T4_CU_PER_SEC, 5)
        log(f"Batch complete: runtime_alive_s={rt_elapsed}s, total_est_cu={total_cu:.5f} CU, jobs_ok={sum(1 for j in job_results if j['status']=='ok')}/{len(benchmarks)}")
        final_status = "done"
    except Exception as exc:
        log(f"BATCH FATAL: {type(exc).__name__}: {exc}")
        update_state(state_path, {"fatal_error": redact_text(f"{type(exc).__name__}: {exc}")})
        final_status = "failed"
    finally:
        rt_alive_final = round(time.monotonic() - t_rt0, 3) if t_rt0 else 0.0
        log("Cleaning up Colab runtime(s)...")
        cl = cleanup_new_runtimes(client, registry, initial_runtimes, runtime.name if runtime else None)
        log(f"Cleanup result: deleted={cl['deleted']}, remaining={cl['remaining_count']}, errors={cl['errors']}")
        update_state(state_path, {
            "status": final_status,
            "finished_at": utc_now(),
            "jobs": job_results,
            "budget_stopped": budget_stopped,
            "runtime_alive_seconds": rt_alive_final,
            "total_estimated_cu": round(rt_alive_final * T4_CU_PER_SEC, 5),
            "cleanup": cl,
            "remaining_colab_runtimes": cl.get("remaining_count"),
        })
        log_fh.close()
    return 0 if final_status == "done" else 1


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", action="store_true")
    ap.add_argument("--watchdog", action="store_true")
    ap.add_argument("--manifest", default="/data/tmp/phase11_boards_manifest.json")
    ap.add_argument("--out-root", default="/data/tmp/phase11_live_outputs")
    ap.add_argument("--state", default="/data/tmp/phase11_live_state.json")
    ap.add_argument("--log", default="/data/tmp/phase11_live_batch.log")
    ap.add_argument("--batch-pid", type=int, default=0)
    ap.add_argument("--hard-timeout", type=int, default=HARD_RUNTIME_WALL_S + 45)
    args = ap.parse_args()
    if args.watchdog:
        return run_watchdog(Path(args.state), args.batch_pid, args.hard_timeout)
    if args.start:
        return run_batch(Path(args.manifest), Path(args.out_root), Path(args.state), Path(args.log))
    ap.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
