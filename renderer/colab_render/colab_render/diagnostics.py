"""CPU-only Jupyter REST & WebSocket diagnostic suite for Google Colab."""

from __future__ import annotations

import hashlib
import json
import sys
import textwrap
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from colab_render.colab_api import ColabApiClient, ColabRuntime, OwnedRuntimeRegistry
from colab_render.config import ColabRenderConfig, build_cpu_runtime_spec
from colab_render.credentials import (
    ADCTokenManager,
    inspect_auth_status,
    redact_secrets,
    redact_text,
    wipe_ephemeral_token_file,
)
from colab_render.jupyter_client import ColabJupyterClient

DIAGNOSTIC_PROBES: tuple[str, ...] = (
    "hello_colab",
    "file_roundtrip",
    "heartbeat_90s",
    "subprocess_streaming",
    "completion_and_status",
)


def resolve_probes(probes: list[str] | tuple[str, ...] | None) -> list[str]:
    """Validate requested diagnostic probe names or return the default full suite."""
    selected = list(probes) if probes else list(DIAGNOSTIC_PROBES)
    unknown = [p for p in selected if p not in DIAGNOSTIC_PROBES]
    if unknown:
        raise ValueError(
            f"Unknown diagnostic probe(s): {unknown}. Valid choices: {list(DIAGNOSTIC_PROBES)}"
        )
    return selected


class ColabDiagnosticRunner:
    """Runs isolated CPU-only Jupyter communication diagnostics with guaranteed cleanup."""

    def __init__(
        self,
        config: ColabRenderConfig | None = None,
        token_manager: ADCTokenManager | None = None,
        colab_api: ColabApiClient | None = None,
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
        self.jupyter_factory = jupyter_factory or self._default_jupyter_factory
        self.owned_registry = OwnedRuntimeRegistry(self.config.owned_runtimes_path)

    @staticmethod
    def _default_jupyter_factory(
        runtime: ColabRuntime, colab_api: ColabApiClient
    ) -> ColabJupyterClient:
        if runtime.connection_info is None:
            runtime = colab_api.get_runtime(runtime.name)
        assert runtime.connection_info is not None
        return ColabJupyterClient(
            connection=runtime.connection_info,
            refresh_connection_fn=lambda: colab_api.get_runtime(runtime.name).connection_info,  # type: ignore[return-value]
        )

    def dry_run(
        self,
        cpu_only: bool = True,
        probes: list[str] | tuple[str, ...] | None = None,
        timeout_s: int = 300,
        heartbeat_seconds: int = 90,
        heartbeat_interval: int = 10,
        wipe_ephemeral_token: bool = True,
    ) -> dict[str, Any]:
        """Validate diagnostic configuration without calling live Colab APIs."""
        if not cpu_only:
            raise ValueError("Phase 3.2 diagnostics require cpu_only=True")
        selected = resolve_probes(probes)
        return {
            "mode": "dry-run",
            "cpu_only": True,
            "runtime_spec": build_cpu_runtime_spec(high_mem=False),
            "probes": selected,
            "timeout_s": timeout_s,
            "heartbeat_seconds": heartbeat_seconds,
            "heartbeat_interval": heartbeat_interval,
            "wipe_ephemeral_token": wipe_ephemeral_token,
            "preserves_unowned_runtimes": True,
            "live_api_calls": 0,
            "auth_status": inspect_auth_status(
                adc_path=self.config.adc_path,
                access_token_file=self.config.access_token_file,
            ),
        }

    def _run_probe(
        self,
        probe: str,
        jupyter: ColabJupyterClient,
        kernel_id: str,
        run_id: str,
        remaining_s: int,
        heartbeat_seconds: int,
        heartbeat_interval: int,
    ) -> dict[str, Any]:
        t0 = time.monotonic()

        if probe == "hello_colab":
            code = 'print("HELLO_COLAB", flush=True)\n'
            res = jupyter.execute(
                kernel_id=kernel_id,
                code=code,
                timeout_s=remaining_s,
                on_stdout=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
                on_stderr=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
            )
            passed = (
                res.status == "ok"
                and "HELLO_COLAB" in res.stdout
                and res.iopub_msg_count > 0
                and res.kernel_ready_verified
            )
            return {
                "probe": probe,
                "passed": passed,
                "duration_s": round(time.monotonic() - t0, 3),
                "iopub_msg_count": res.iopub_msg_count,
                "shell_msg_count": res.shell_msg_count,
                "kernel_ready_verified": res.kernel_ready_verified,
                "stdout_preview": redact_text(res.stdout.strip()[:200]),
                "error": redact_text(f"{res.error_name}: {res.error_value}") if res.status != "ok" else None,
            }

        if probe == "file_roundtrip":
            nonce = uuid.uuid4().hex
            expected_text = f"colab_phase32_roundtrip:{run_id}:{nonce}\n"
            expected_sha = hashlib.sha256(expected_text.encode("utf-8")).hexdigest()
            remote_path = f"diag_{run_id}/roundtrip.txt"
            code = textwrap.dedent(
                f"""
                import hashlib, pathlib
                p = pathlib.Path({json.dumps(remote_path)})
                p.parent.mkdir(parents=True, exist_ok=True)
                data = {json.dumps(expected_text)}
                p.write_text(data, encoding="utf-8")
                sha = hashlib.sha256(data.encode("utf-8")).hexdigest()
                print(f"FILE_WRITTEN_OK sha256={{sha}}", flush=True)
                """
            ).strip()
            res = jupyter.execute(
                kernel_id=kernel_id,
                code=code,
                timeout_s=remaining_s,
                on_stdout=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
                on_stderr=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
            )
            retrieved_text = jupyter.read_remote_text(remote_path, timeout_s=min(30, remaining_s))
            retrieved_sha = hashlib.sha256(retrieved_text.encode("utf-8")).hexdigest()
            passed = (
                res.status == "ok"
                and "FILE_WRITTEN_OK" in res.stdout
                and retrieved_text == expected_text
                and retrieved_sha == expected_sha
            )
            return {
                "probe": probe,
                "passed": passed,
                "duration_s": round(time.monotonic() - t0, 3),
                "iopub_msg_count": res.iopub_msg_count,
                "shell_msg_count": res.shell_msg_count,
                "remote_path": remote_path,
                "expected_sha256": expected_sha,
                "retrieved_sha256": retrieved_sha,
            }

        if probe == "heartbeat_90s":
            ticks = max(1, heartbeat_seconds // max(1, heartbeat_interval))
            step_sleep = heartbeat_seconds / ticks
            remote_status = f"diag_{run_id}/heartbeat_status.json"
            code = textwrap.dedent(
                f"""
                import json, os, pathlib, time
                p = pathlib.Path({json.dumps(remote_status)})
                p.parent.mkdir(parents=True, exist_ok=True)
                t0 = time.monotonic()
                for i in range(1, {ticks} + 1):
                    time.sleep({step_sleep!r})
                    elapsed = round(time.monotonic() - t0, 2)
                    print(f"[DIAG:HEARTBEAT] tick={{i}}/{ticks} elapsed={{elapsed}}s", flush=True)
                    tmp = p.parent / f".hb_{{i}}.tmp"
                    tmp.write_text(json.dumps({{"state": "running", "ticks": i, "elapsed_s": elapsed}}), encoding="utf-8")
                    os.replace(tmp, p)
                final_elapsed = round(time.monotonic() - t0, 2)
                tmp = p.parent / ".hb_done.tmp"
                tmp.write_text(json.dumps({{"state": "completed", "ticks": {ticks}, "elapsed_s": final_elapsed}}), encoding="utf-8")
                os.replace(tmp, p)
                print(f"[DIAG:HEARTBEAT_DONE] ticks={ticks} elapsed={{final_elapsed}}s", flush=True)
                """
            ).strip()
            poll_s = min(5.0, max(1.0, float(heartbeat_interval)))
            res = jupyter.execute(
                kernel_id=kernel_id,
                code=code,
                timeout_s=remaining_s,
                recv_poll_s=poll_s,
                on_stdout=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
                on_stderr=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
            )
            rest_status = jupyter.read_remote_json(remote_status, timeout_s=min(30, remaining_s))
            expected_markers = [f"tick={i}/{ticks}" for i in range(1, ticks + 1)]
            all_markers = all(m in res.stdout for m in expected_markers)
            passed = (
                res.status == "ok"
                and all_markers
                and "HEARTBEAT_DONE" in res.stdout
                and rest_status.get("state") == "completed"
                and rest_status.get("ticks") == ticks
            )
            return {
                "probe": probe,
                "passed": passed,
                "duration_s": round(time.monotonic() - t0, 3),
                "heartbeat_seconds": heartbeat_seconds,
                "heartbeat_interval": heartbeat_interval,
                "expected_ticks": ticks,
                "iopub_msg_count": res.iopub_msg_count,
                "shell_msg_count": res.shell_msg_count,
                "rest_status": rest_status,
            }

        if probe == "subprocess_streaming":
            code = textwrap.dedent(
                """
                import subprocess, sys
                child = (
                    "import sys, time\\n"
                    "for i in range(3):\\n"
                    "    print(f'SUBPROC_LINE_' + str(i), flush=True)\\n"
                    "    time.sleep(0.1)\\n"
                    "print('SUBPROC_STDERR_LINE', file=sys.stderr, flush=True)\\n"
                )
                p = subprocess.Popen(
                    [sys.executable, "-u", "-c", child],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    bufsize=1,
                )
                assert p.stdout is not None
                for line in p.stdout:
                    print(f"[SUBPROC] {line.rstrip()}", flush=True)
                rc = p.wait(timeout=30)
                print(f"SUBPROC_EXIT={rc}", flush=True)
                assert rc == 0
                """
            ).strip()
            res = jupyter.execute(
                kernel_id=kernel_id,
                code=code,
                timeout_s=remaining_s,
                on_stdout=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
                on_stderr=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
            )
            required = ("SUBPROC_LINE_0", "SUBPROC_LINE_1", "SUBPROC_LINE_2", "SUBPROC_STDERR_LINE", "SUBPROC_EXIT=0")
            passed = res.status == "ok" and res.iopub_msg_count > 0 and all(r in res.stdout for r in required)
            return {
                "probe": probe,
                "passed": passed,
                "duration_s": round(time.monotonic() - t0, 3),
                "iopub_msg_count": res.iopub_msg_count,
                "shell_msg_count": res.shell_msg_count,
                "matched_markers": [r for r in required if r in res.stdout],
            }

        if probe == "completion_and_status":
            remote_status = f"diag_{run_id}/worker_status.json"
            code = textwrap.dedent(
                f"""
                import json, os, pathlib, time
                p = pathlib.Path({json.dumps(remote_status)})
                p.parent.mkdir(parents=True, exist_ok=True)
                stages = []
                for state, stg in (("STARTED", "INIT"), ("RUNNING", "STAGE_1"), ("RUNNING", "STAGE_2"), ("COMPLETED", "COMPLETED")):
                    stages.append(stg)
                    tmp = p.parent / f".st_{{stg}}.tmp"
                    tmp.write_text(json.dumps({{"state": state, "stage": stg, "stages": stages}}), encoding="utf-8")
                    os.replace(tmp, p)
                    print(f"[DIAG:STAGE:{{stg}}]", flush=True)
                    time.sleep(0.05)
                print("DIAG_COMPLETE_OK", flush=True)
                """
            ).strip()
            res = jupyter.execute(
                kernel_id=kernel_id,
                code=code,
                timeout_s=remaining_s,
                on_stdout=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
                on_stderr=lambda chunk: print(chunk, end="", file=sys.stderr, flush=True),
            )
            rest_status = jupyter.read_remote_json(remote_status, timeout_s=min(30, remaining_s))
            passed = (
                res.status == "ok"
                and "DIAG_COMPLETE_OK" in res.stdout
                and res.iopub_msg_count > 0
                and rest_status.get("state") == "COMPLETED"
                and rest_status.get("stages") == ["INIT", "STAGE_1", "STAGE_2", "COMPLETED"]
            )
            return {
                "probe": probe,
                "passed": passed,
                "duration_s": round(time.monotonic() - t0, 3),
                "iopub_msg_count": res.iopub_msg_count,
                "shell_msg_count": res.shell_msg_count,
                "rest_status": rest_status,
            }

        raise ValueError(f"Unsupported probe: {probe}")

    def run(
        self,
        cpu_only: bool = True,
        probes: list[str] | tuple[str, ...] | None = None,
        timeout_s: int = 300,
        heartbeat_seconds: int = 90,
        heartbeat_interval: int = 10,
        wipe_ephemeral_token: bool = True,
    ) -> dict[str, Any]:
        """Provision one ephemeral CPU runtime, execute all diagnostic probes, and guarantee cleanup."""
        if not cpu_only:
            raise ValueError("Phase 3.2 diagnostics require cpu_only=True")

        selected = resolve_probes(probes)
        run_id = uuid.uuid4().hex[:10]
        runtime_spec = build_cpu_runtime_spec(high_mem=False)
        t0 = time.monotonic()
        deadline = t0 + timeout_s

        runtime: ColabRuntime | None = None
        jupyter: ColabJupyterClient | None = None
        kernel_id: str | None = None
        probe_results: dict[str, dict[str, Any]] = {}
        run_error: str | None = None
        runtime_deleted_verified = False
        ephemeral_token_wiped = False

        try:
            prov_budget = max(1, int(deadline - time.monotonic()))
            runtime = self.colab_api.create_runtime(
                runtime_spec=runtime_spec,
                timeout_s=min(120, prov_budget),
                allow_retry=False,
            )
            self.owned_registry.register(runtime.name, job_id=f"diag-{run_id}", gpu="NONE")

            jupyter = self.jupyter_factory(runtime, self.colab_api)
            kernel_id = jupyter.create_kernel("python3")

            for probe in selected:
                remaining_s = int(deadline - time.monotonic())
                if remaining_s <= 0:
                    raise TimeoutError(
                        f"CPU diagnostic run exceeded overall budget ({timeout_s}s) before probe '{probe}'"
                    )
                try:
                    probe_results[probe] = self._run_probe(
                        probe=probe,
                        jupyter=jupyter,
                        kernel_id=kernel_id,
                        run_id=run_id,
                        remaining_s=remaining_s,
                        heartbeat_seconds=heartbeat_seconds,
                        heartbeat_interval=heartbeat_interval,
                    )
                except Exception as exc:
                    probe_results[probe] = {
                        "probe": probe,
                        "passed": False,
                        "error": redact_text(f"{type(exc).__name__}: {exc}"),
                    }
        except Exception as exc:
            run_error = redact_text(f"{type(exc).__name__}: {exc}")
        finally:
            if jupyter is not None and kernel_id is not None:
                jupyter.delete_kernel(kernel_id)
            if runtime is not None and self.owned_registry.is_owned(runtime.name):
                try:
                    self.colab_api.delete_runtime(runtime.name, timeout_s=self.config.cleanup_timeout_s)
                    self.owned_registry.unregister(runtime.name)
                    remaining_runtimes = {r.name for r in self.colab_api.list_runtimes()}
                    runtime_deleted_verified = runtime.name not in remaining_runtimes
                except Exception as cleanup_exc:
                    err_txt = redact_text(f"cleanup: {cleanup_exc}")
                    run_error = f"{run_error}; {err_txt}" if run_error else err_txt
            if wipe_ephemeral_token:
                try:
                    ephemeral_token_wiped = wipe_ephemeral_token_file(self.config.access_token_file)
                except Exception as wipe_exc:
                    err_txt = redact_text(f"token_wipe: {wipe_exc}")
                    run_error = f"{run_error}; {err_txt}" if run_error else err_txt

        all_passed = (
            run_error is None
            and len(probe_results) == len(selected)
            and all(probe_results[p].get("passed") for p in selected)
        )
        return {
            "run_id": run_id,
            "status": "PASSED" if all_passed else "FAILED",
            "cpu_only": True,
            "runtime_spec": runtime_spec,
            "runtime_name": runtime.name if runtime else None,
            "runtime_deleted_verified": runtime_deleted_verified,
            "ephemeral_token_wiped": ephemeral_token_wiped,
            "total_duration_s": round(time.monotonic() - t0, 3),
            "probes": redact_secrets(probe_results),
            "error": redact_text(run_error) if run_error else None,
        }
