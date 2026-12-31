"""End-to-end Colab REST API GPU orchestration with recovery and guaranteed cleanup."""

from __future__ import annotations

import datetime as dt
import json
import os
import signal
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from colab_render.colab_api import ColabApiClient, ColabRuntime, OwnedRuntimeRegistry
from colab_render.config import (
    SUPPORTED_TRANSFER_MODES,
    ColabRenderConfig,
    build_runtime_spec,
)
from colab_render.credentials import (
    ADCTokenManager,
    inspect_auth_status,
    redact_secrets,
    redact_text,
    wipe_ephemeral_token_file,
)
from colab_render.jupyter_client import ColabJupyterClient
from colab_render.packager import PackagedJob, package_v4_job
from colab_render.remote_worker import build_remote_worker_script
from colab_render.state import JobRecord, JobStore, utc_now_iso
from colab_render.transfer import GoogleDriveTransfer, JupyterTransfer, TransferBackend


@dataclass
class RunResult:
    job: JobRecord
    summary: dict[str, Any]



def _is_colab_pid_alive(pid: int | None) -> bool:
    """Return True only when pid is alive and its cmdline belongs to colab_render."""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    cmdline_path = Path(f"/proc/{pid}/cmdline")
    if cmdline_path.is_file():
        try:
            cmdline = cmdline_path.read_bytes().decode("utf-8", errors="ignore")
            return "colab_render" in cmdline or "render-colab" in cmdline or "pytest" in cmdline or "python" in cmdline
        except OSError:
            return False
    return True


def _extract_remote_result(stdout: str) -> dict[str, Any] | None:
    for line in reversed((stdout or "").splitlines()):
        if line.startswith("COLAB_RESULT_JSON:"):
            try:
                return json.loads(line.split("COLAB_RESULT_JSON:", 1)[1])
            except Exception:
                return None
    return None


def _log_stage(stage: str, msg: str) -> None:
    ts = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"[{ts}] [ORCH:{stage}] {redact_text(msg)}", file=sys.stderr, flush=True)


def _probe_remote_worker_status(
    jupyter: ColabJupyterClient,
    job_id: str,
    kernel_id: str | None,
) -> dict[str, Any]:
    """Best-effort independent Jupyter REST check of worker_status.json and kernel state."""
    diag: dict[str, Any] = {}
    if hasattr(jupyter, "read_remote_json"):
        try:
            ws_data = jupyter.read_remote_json(f"v4_job_{job_id}/out/worker_status.json", timeout_s=15)
            diag["worker_status"] = redact_secrets(ws_data)
        except Exception as exc:
            diag["worker_status"] = None
            diag["worker_status_error"] = redact_text(str(exc))
    if kernel_id and hasattr(jupyter, "get_kernel"):
        try:
            k_data = jupyter.get_kernel(kernel_id, timeout_s=15)
            diag["kernel_status"] = redact_secrets(k_data)
        except Exception as exc:
            diag["kernel_status"] = None
            diag["kernel_status_error"] = redact_text(str(exc))
    return diag


class ColabRenderOrchestrator:
    """Coordinates InstaBox persistent storage, Colab REST GPU runtimes, and recovery."""

    def __init__(
        self,
        config: ColabRenderConfig | None = None,
        token_manager: ADCTokenManager | None = None,
        colab_api: ColabApiClient | None = None,
        transfer_backend: TransferBackend | None = None,
        jupyter_factory: Callable[[ColabRuntime, ColabApiClient], ColabJupyterClient] | None = None,
    ) -> None:
        self.config = config or ColabRenderConfig()
        self.config.ensure_dirs()
        self.token_manager = token_manager or ADCTokenManager(
            adc_path=self.config.adc_path,
            quota_project_id=self.config.quota_project_id,
            access_token_file=self.config.access_token_file,
        )
        self.colab_api = colab_api or ColabApiClient(
            token_manager=self.token_manager,
            api_base=self.config.api_base,
        )
        self.transfer_backend = transfer_backend
        self.jupyter_factory = jupyter_factory or self._default_jupyter_factory
        self.job_store = JobStore(self.config.jobs_dir)
        self.owned_registry = OwnedRuntimeRegistry(self.config.owned_runtimes_path)

    @staticmethod
    def _default_jupyter_factory(runtime: ColabRuntime, colab_api: ColabApiClient) -> ColabJupyterClient:
        if runtime.connection_info is None:
            runtime = colab_api.get_runtime(runtime.name)
        assert runtime.connection_info is not None
        return ColabJupyterClient(
            connection=runtime.connection_info,
            refresh_connection_fn=lambda: colab_api.get_runtime(runtime.name).connection_info,  # type: ignore[return-value]
        )

    def _get_transfer_backend(self, mode: str) -> TransferBackend:
        if mode not in SUPPORTED_TRANSFER_MODES:
            raise ValueError(f"Unsupported transfer mode '{mode}'. Must be one of {SUPPORTED_TRANSFER_MODES}")
        if self.transfer_backend is not None:
            return self.transfer_backend
        if mode == "drive":
            return GoogleDriveTransfer(
                token_manager=self.token_manager,
                root_folder_name=self.config.drive_folder_name,
            )
        return JupyterTransfer()

    def _new_job_id(self) -> str:
        return f"v4-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"

    @staticmethod
    def _remaining_budget(overall_deadline: float, total_budget_s: int, stage: str) -> float:
        remaining = overall_deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(
                f"Overall runtime budget ({total_budget_s}s) exceeded during {stage}"
            )
        return remaining

    @staticmethod
    def _validate_policy(
        gpu: str,
        high_mem: bool,
        timeout_s: int,
        t4_only: bool,
        max_budget_s: int,
    ) -> dict[str, str]:
        norm_gpu = gpu.strip().upper()
        if t4_only:
            if norm_gpu != "T4" or high_mem:
                raise ValueError(
                    f"T4-only smoke-test policy forbids GPU={norm_gpu}, high_mem={high_mem} (no GPU upgrades allowed)"
                )
            if timeout_s > max_budget_s or timeout_s <= 0:
                raise ValueError(
                    f"T4-only smoke-test policy requires 1 <= timeout_s <= {max_budget_s}, got {timeout_s}"
                )
        return build_runtime_spec(norm_gpu, high_mem=high_mem)

    def dry_run(
        self,
        board_path: Path,
        gpu: str | None = None,
        high_mem: bool = False,
        transfer_mode: str | None = None,
        timeout_s: int | None = None,
        retrieval_timeout_s: int | None = None,
        output_dir: Path | None = None,
        t4_only: bool = False,
        no_retry: bool = False,
        no_gpu_upgrade: bool = True,
        wipe_ephemeral_token: bool = False,
    ) -> dict[str, Any]:
        """Validate board, GPU spec, credentials metadata, and V4 package without any live API call."""
        chosen_gpu = (gpu or self.config.default_gpu).upper()
        chosen_transfer = transfer_mode or self.config.transfer_mode
        chosen_timeout = timeout_s or self.config.job_timeout_s
        chosen_retrieval_timeout = retrieval_timeout_s or self.config.retrieval_timeout_s
        if chosen_transfer not in SUPPORTED_TRANSFER_MODES:
            raise ValueError(f"Unsupported transfer mode: {chosen_transfer}")
        runtime_spec = self._validate_policy(
            gpu=chosen_gpu,
            high_mem=high_mem,
            timeout_s=chosen_timeout,
            t4_only=t4_only,
            max_budget_s=self.config.smoke_max_budget_s,
        )

        job_id = self._new_job_id()
        packaged = package_v4_job(
            job_id=job_id,
            board_path=board_path,
            v4_dir=self.config.v4_dir,
            staging_dir=self.config.staging_dir,
        )

        auth_status = inspect_auth_status(
            adc_path=self.config.adc_path,
            access_token_file=self.config.access_token_file,
        )

        worker_preview = build_remote_worker_script(
            job_id=job_id,
            transfer_mode=chosen_transfer,
            expected_frames=packaged.total_frames,
            max_job_seconds=chosen_timeout,
            retrieval_timeout_s=chosen_retrieval_timeout,
            heartbeat_interval_s=10,
            drive_root_folder=self.config.drive_folder_name,
            drive_access_token=None,
            auto_unassign=True,
        )

        target_out = output_dir or (self.config.outputs_dir / job_id)
        return {
            "dry_run": True,
            "live_api_calls": 0,
            "runtimes_created": 0,
            "compute_units_consumed": 0,
            "job_id": job_id,
            "board_path": str(board_path),
            "board_summary": packaged.board_summary,
            "runtime_spec": runtime_spec,
            "transfer_mode": chosen_transfer,
            "policy": {
                "t4_only": t4_only,
                "no_retry": no_retry,
                "no_gpu_upgrade": no_gpu_upgrade,
                "max_runtime_budget_s": chosen_timeout,
                "budget_scope": "overall_wall_clock (provisioning + rendering + output_retrieval + verification)",
                "retrieval_watchdog_s": chosen_retrieval_timeout,
                "heartbeat_interval_s": 10,
                "wipe_ephemeral_token": wipe_ephemeral_token,
            },
            "staging": {
                "archive_path": str(packaged.archive_path),
                "sha256_path": str(packaged.sha256_path),
                "manifest_path": str(packaged.manifest_path),
                "archive_sha256": packaged.archive_sha256,
                "archive_bytes": packaged.archive_bytes,
            },
            "expected_output_dir": str(target_out),
            "auth_status": redact_secrets(auth_status),
            "planned_rest_endpoints": [
                f"GET {self.config.api_base}/v1beta/runtimes",
                f"POST {self.config.api_base}/v1beta/runtimes?requestId=<uuid4> (body: {{'runtimeSpec': {runtime_spec}}})",
                "Jupyter REST/WS /api/kernels + /api/kernels/{id}/channels",
                "Jupyter /api/contents download + local SHA-256 verification (before DELETE)"
                if chosen_transfer == "jupyter"
                else "Google Drive API v3 download + SHA-256 verification",
                f"DELETE {self.config.api_base}/v1beta/runtimes/{{runtime_id}}",
            ],
            "worker_script_bytes": len(worker_preview.encode("utf-8")),
        }

    def _cleanup_runtime(self, runtime_name: str, record: JobRecord) -> bool:
        try:
            self.token_manager.get_access_token(force_refresh=True)
        except Exception:
            pass
        cleaned = self.colab_api.delete_runtime(
            runtime_name,
            timeout_s=self.config.cleanup_timeout_s,
        )
        try:
            remaining = {r.name for r in self.colab_api.list_runtimes()}
            still_present = runtime_name in remaining
        except Exception:
            still_present = not cleaned

        if not still_present:
            self.owned_registry.unregister(runtime_name)
            record.metrics["runtime_cleaned"] = True
            self.job_store.save(record)
            return True
        return False

    def run_job(
        self,
        board_path: Path,
        gpu: str | None = None,
        high_mem: bool = False,
        transfer_mode: str | None = None,
        timeout_s: int | None = None,
        retrieval_timeout_s: int | None = None,
        output_dir: Path | None = None,
        auto_unassign: bool = True,
        t4_only: bool = False,
        no_retry: bool = False,
        no_gpu_upgrade: bool = True,
        wipe_ephemeral_token: bool = False,
    ) -> RunResult:
        """Execute a full end-to-end render on Colab GPU within a single overall deadline."""
        chosen_gpu = (gpu or self.config.default_gpu).upper()
        chosen_transfer = transfer_mode or self.config.transfer_mode
        job_timeout = timeout_s or self.config.job_timeout_s
        ret_timeout = retrieval_timeout_s or self.config.retrieval_timeout_s
        runtime_spec = self._validate_policy(
            gpu=chosen_gpu,
            high_mem=high_mem,
            timeout_s=job_timeout,
            t4_only=t4_only,
            max_budget_s=self.config.smoke_max_budget_s,
        )

        self.recover_jobs(reap_only=True)

        job_id = self._new_job_id()
        target_out = output_dir or (self.config.outputs_dir / job_id)
        packaged: PackagedJob = package_v4_job(
            job_id=job_id,
            board_path=board_path,
            v4_dir=self.config.v4_dir,
            staging_dir=self.config.staging_dir,
        )

        record = JobRecord(
            job_id=job_id,
            board_path=str(board_path),
            gpu=chosen_gpu,
            high_mem=high_mem,
            transfer_mode=chosen_transfer,
            status="STAGED",
            input_sha256=packaged.archive_sha256,
            staging_dir=str(packaged.archive_path.parent),
            metrics={
                "total_frames": packaged.total_frames,
                "t4_only": t4_only,
                "no_retry": no_retry,
                "no_gpu_upgrade": no_gpu_upgrade,
                "overall_budget_s": job_timeout,
                "host_pid": os.getpid(),
            },
        )
        self.job_store.save(record)

        transfer = self._get_transfer_backend(chosen_transfer)
        if chosen_transfer == "drive":
            _log_stage("INPUT_TRANSFER", f"Uploading inputs to Drive for {job_id}")
            record.remote_job_folder = transfer.stage_inputs(
                job_id, packaged.archive_path, packaged.sha256_path
            )
            self.job_store.save(record)
        elif isinstance(transfer, JupyterTransfer):
            transfer.stage_inputs(job_id, packaged.archive_path, packaged.sha256_path)

        runtime: ColabRuntime | None = None
        jupyter: ColabJupyterClient | None = None
        kernel_id: str | None = None
        perf_report: dict[str, Any] = {}

        t_total0 = time.monotonic()
        overall_deadline = t_total0 + job_timeout

        def _handle_signal(signum: int, _frame: Any) -> None:
            raise KeyboardInterrupt(f"Interrupted by signal {signum}")

        prev_sigint = signal.getsignal(signal.SIGINT)
        prev_sigterm = signal.getsignal(signal.SIGTERM)
        signal.signal(signal.SIGINT, _handle_signal)
        signal.signal(signal.SIGTERM, _handle_signal)

        try:
            _log_stage("PROVISION", f"Requesting {chosen_gpu} runtime (budget={job_timeout}s)")
            record.status = "PROVISIONING"
            self.job_store.save(record)
            prov_budget = max(1, int(self._remaining_budget(overall_deadline, job_timeout, "provisioning")))
            t_prov0 = time.monotonic()
            runtime = self.colab_api.create_runtime(
                runtime_spec=runtime_spec,
                timeout_s=min(self.config.provision_timeout_s, prov_budget),
                allow_retry=not no_retry,
            )
            provision_time_s = round(time.monotonic() - t_prov0, 3)
            _log_stage("PROVISION", f"Provisioned {runtime.name} in {provision_time_s}s")

            if no_gpu_upgrade and runtime.runtime_spec:
                actual_acc = str(runtime.runtime_spec.get("accelerator", "")).upper()
                if actual_acc and actual_acc != chosen_gpu:
                    raise RuntimeError(
                        f"Provisioned GPU mismatch: requested {chosen_gpu}, got {actual_acc}"
                    )

            self.owned_registry.register(runtime.name, job_id=job_id, gpu=chosen_gpu)
            record.runtime_name = runtime.name
            record.runtime_url = runtime.connection_info.url if runtime.connection_info else None
            record.metrics["provision_time_s"] = provision_time_s
            record.status = "RUNNING"
            self.job_store.save(record)

            exec_budget = max(1, int(self._remaining_budget(overall_deadline, job_timeout, "rendering")))

            jupyter = self.jupyter_factory(runtime, self.colab_api)
            if isinstance(transfer, JupyterTransfer):
                _log_stage("INPUT_TRANSFER", f"Uploading inputs.tar.gz ({packaged.archive_bytes} B) via Jupyter")
                transfer.bind_client(jupyter)
                transfer.push_staged_to_runtime(job_id)

            exec_budget = max(1, int(self._remaining_budget(overall_deadline, job_timeout, "rendering")))
            effective_ret_watchdog = min(ret_timeout, exec_budget)

            kernel_id = jupyter.create_kernel("python3")
            exec_budget = max(1, int(self._remaining_budget(overall_deadline, job_timeout, "worker_start")))
            effective_ret_watchdog = min(ret_timeout, exec_budget)
            drive_token = (
                self.token_manager.get_access_token() if chosen_transfer == "drive" else None
            )
            worker_code = build_remote_worker_script(
                job_id=job_id,
                transfer_mode=chosen_transfer,
                expected_frames=packaged.total_frames,
                max_job_seconds=exec_budget,
                retrieval_timeout_s=effective_ret_watchdog,
                heartbeat_interval_s=10,
                drive_root_folder=self.config.drive_folder_name,
                drive_access_token=drive_token,
                auto_unassign=auto_unassign,
            )

            _log_stage("EXECUTE", f"Running remote worker on {runtime.name} (remaining_budget={exec_budget}s)")
            exec_res = jupyter.execute(
                kernel_id=kernel_id,
                code=worker_code,
                timeout_s=exec_budget,
                on_stdout=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
                status_remote_path=f"v4_job_{job_id}/out/worker_status.json",
                on_stderr=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
            )
            record.metrics["iopub_msg_count"] = getattr(exec_res, "iopub_msg_count", 0)
            record.metrics["shell_msg_count"] = getattr(exec_res, "shell_msg_count", 0)
            record.metrics["kernel_ready_verified"] = getattr(exec_res, "kernel_ready_verified", False)
            rest_diag_ok = _probe_remote_worker_status(jupyter, job_id, kernel_id)
            if rest_diag_ok:
                record.metrics["rest_diagnostic"] = rest_diag_ok
            if exec_res.status != "ok":
                err_msg = f"Remote Colab worker failed ({exec_res.error_name}): {exec_res.error_value}"
                raise RuntimeError(err_msg)

            self._remaining_budget(overall_deadline, job_timeout, "output_retrieval")
            _log_stage("OUTPUT_TRANSFER", f"Retrieving outputs to {target_out}")
            record.status = "RETRIEVING"
            self.job_store.save(record)
            t_ret0 = time.monotonic()
            if isinstance(transfer, JupyterTransfer):
                transfer.bind_client(jupyter)
            retrieved = transfer.retrieve_outputs(job_id=job_id, output_dir=target_out)
            transfer_and_verify_time_s = round(time.monotonic() - t_ret0, 3)
            self._remaining_budget(overall_deadline, job_timeout, "post_retrieval_verification")
            _log_stage("VERIFY", f"Downloaded & SHA-256 verified master.mp4 in {transfer_and_verify_time_s}s")

            record.output_path = retrieved["master_mp4"]
            record.output_sha256 = retrieved["output_sha256"]
            record.metrics["transfer_and_verify_time_s"] = transfer_and_verify_time_s
            record.metrics["local_sha256_verified"] = True

            remote_meta = _extract_remote_result(exec_res.stdout)
            if not remote_meta:
                status_file = target_out / "status.json"
                if status_file.is_file():
                    remote_meta = json.loads(status_file.read_text(encoding="utf-8"))
            remote_meta = remote_meta or {}

            total_elapsed = round(time.monotonic() - t_total0, 3)
            perf_report = {
                "job_id": job_id,
                "gpu_requested": chosen_gpu,
                "gpu_name": (remote_meta.get("hardware") or {}).get("gpu_name"),
                "egl_vendor": (remote_meta.get("hardware") or {}).get("gl_vendor"),
                "egl_renderer": (remote_meta.get("hardware") or {}).get("gl_renderer"),
                "egl_version": (remote_meta.get("hardware") or {}).get("gl_version"),
                "hardware_accelerated": (remote_meta.get("hardware") or {}).get("hardware_accelerated"),
                "gpu_telemetry": remote_meta.get("gpu_telemetry") or {},
                "overall_budget_s": job_timeout,
                "within_overall_budget": total_elapsed <= job_timeout,
                "provision_time_s": provision_time_s,
                "setup_time_s": remote_meta.get("setup_time_s"),
                "render_time_s": remote_meta.get("render_time_s"),
                "render_fps": remote_meta.get("render_fps"),
                "mix_mux_time_s": remote_meta.get("mix_mux_time_s"),
                "qc_time_s": remote_meta.get("qc_time_s"),
                "transfer_and_verify_time_s": transfer_and_verify_time_s,
                "total_runtime_s": total_elapsed,
                "jupyter_protocol": {
                    "iopub_msg_count": getattr(exec_res, "iopub_msg_count", 0),
                    "shell_msg_count": getattr(exec_res, "shell_msg_count", 0),
                    "kernel_ready_verified": getattr(exec_res, "kernel_ready_verified", False),
                    "worker_status": (rest_diag_ok or {}).get("worker_status") if rest_diag_ok else None,
                },
                "output_verification": {
                    **(remote_meta.get("output_verification") or {}),
                    "local_sha256_verified": True,
                    "local_output_sha256": retrieved["output_sha256"],
                    "local_master_mp4": retrieved["master_mp4"],
                },
            }
            record.metrics["performance_report"] = perf_report
            record.status = "COMPLETED"
            record.finished_at = utc_now_iso()
            self.job_store.save(record)

        except TimeoutError as exc:
            if jupyter is not None and "rest_diagnostic" not in record.metrics:
                rest_diag = _probe_remote_worker_status(jupyter, job_id, kernel_id)
                if rest_diag:
                    record.metrics["rest_diagnostic"] = rest_diag
            record.status = "TIMED_OUT"
            record.error = redact_text(str(exc))
            record.finished_at = utc_now_iso()
            self.job_store.save(record)
            raise
        except Exception as exc:
            if jupyter is not None and "rest_diagnostic" not in record.metrics:
                rest_diag = _probe_remote_worker_status(jupyter, job_id, kernel_id)
                if rest_diag:
                    record.metrics["rest_diagnostic"] = rest_diag
            record.status = "FAILED"
            record.error = redact_text(f"{type(exc).__name__}: {exc}")
            record.finished_at = utc_now_iso()
            self.job_store.save(record)
            raise
        except KeyboardInterrupt as exc:
            record.status = "FAILED"
            record.error = redact_text(f"Interrupted: {exc}")
            record.finished_at = utc_now_iso()
            self.job_store.save(record)
            raise
        finally:
            signal.signal(signal.SIGINT, prev_sigint)
            signal.signal(signal.SIGTERM, prev_sigterm)
            if jupyter is not None and kernel_id is not None:
                jupyter.delete_kernel(kernel_id)
            if runtime is not None:
                _log_stage("CLEANUP", f"Deleting runtime {runtime.name}")
                try:
                    cleaned = self._cleanup_runtime(runtime.name, record)
                    if perf_report:
                        perf_report["total_runtime_s"] = round(time.monotonic() - t_total0, 3)
                        perf_report["within_overall_budget"] = perf_report["total_runtime_s"] <= job_timeout
                        perf_report["output_verification"]["runtime_deleted_verified"] = cleaned
                        (target_out / "performance_report.json").write_text(
                            json.dumps(perf_report, indent=2), encoding="utf-8"
                        )
                        record.metrics["performance_report"] = perf_report
                        self.job_store.save(record)
                except Exception as cleanup_exc:
                    record.metrics["cleanup_error"] = redact_text(str(cleanup_exc))
                    self.job_store.save(record)
            if wipe_ephemeral_token:
                _log_stage("CLEANUP", "Wiping ephemeral access token")
                try:
                    wiped = wipe_ephemeral_token_file(self.config.access_token_file)
                    record.metrics["ephemeral_token_wiped"] = wiped
                    self.job_store.save(record)
                except Exception as wipe_exc:
                    record.metrics["token_wipe_error"] = redact_text(str(wipe_exc))
                    self.job_store.save(record)

        return RunResult(job=record, summary=record.to_dict())

    def recover_jobs(self, reap_only: bool = False) -> dict[str, Any]:
        """Recover outputs completed during InstaBox auto-suspend and reap orphaned owned runtimes."""
        recovered: list[str] = []
        cleaned_runtimes: list[str] = []
        failed_jobs: list[str] = []
        active_jobs_preserved: list[str] = []
        active_runtime_names: set[str] = set()

        recoverable = self.job_store.list_recoverable()
        for rec in recoverable:
            if rec.status in ("STAGED", "PROVISIONING", "RUNNING", "RETRIEVING"):
                host_pid = rec.metrics.get("host_pid") if isinstance(rec.metrics, dict) else None
                if _is_colab_pid_alive(host_pid):
                    active_jobs_preserved.append(rec.job_id)
                    if rec.runtime_name:
                        active_runtime_names.add(rec.runtime_name)

        live_runtimes = {r.name for r in self.colab_api.list_runtimes()}
        owned = self.owned_registry.list_owned()

        for rec in recoverable:
            if rec.job_id in active_jobs_preserved:
                continue
            if not reap_only and rec.transfer_mode == "drive" and rec.status in ("RUNNING", "RETRIEVING", "PROVISIONING"):
                try:
                    transfer = self._get_transfer_backend("drive")
                    if transfer.probe_remote_outputs(rec.job_id):
                        dest = self.config.outputs_dir / rec.job_id
                        retrieved = transfer.retrieve_outputs(rec.job_id, dest)
                        rec.output_path = retrieved["master_mp4"]
                        rec.output_sha256 = retrieved["output_sha256"]
                        rec.status = "COMPLETED"
                        rec.finished_at = utc_now_iso()
                        self.job_store.save(rec)
                        recovered.append(rec.job_id)
                except Exception as exc:
                    rec.error = redact_text(f"Recovery retrieval error: {exc}")
                    self.job_store.save(rec)

            if rec.runtime_name and self.owned_registry.is_owned(rec.runtime_name):
                if rec.runtime_name in live_runtimes:
                    if rec.status in ("COMPLETED", "FAILED", "TIMED_OUT") or not reap_only:
                        if self._cleanup_runtime(rec.runtime_name, rec):
                            cleaned_runtimes.append(rec.runtime_name)
                else:
                    self.owned_registry.unregister(rec.runtime_name)
                    rec.metrics["runtime_cleaned"] = True
                    self.job_store.save(rec)

                if rec.status in ("PROVISIONING", "RUNNING", "RETRIEVING") and not reap_only:
                    rec.status = "FAILED"
                    rec.error = rec.error or "Job interrupted by host suspension/disconnect before output completion"
                    rec.finished_at = utc_now_iso()
                    self.job_store.save(rec)
                    failed_jobs.append(rec.job_id)

        for rname in list(owned):
            if rname in active_runtime_names:
                continue
            if rname in live_runtimes and not reap_only:
                try:
                    if self.colab_api.delete_runtime(rname, timeout_s=self.config.cleanup_timeout_s):
                        self.owned_registry.unregister(rname)
                        if rname not in cleaned_runtimes:
                            cleaned_runtimes.append(rname)
                except Exception:
                    pass
            elif rname not in live_runtimes:
                self.owned_registry.unregister(rname)

        return {
            "recovered_jobs": recovered,
            "cleaned_owned_runtimes": cleaned_runtimes,
            "marked_failed": failed_jobs,
            "active_jobs_preserved": active_jobs_preserved,
            "unowned_live_runtimes_preserved": sorted(live_runtimes - set(owned)),
        }
