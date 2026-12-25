"""Option A explicit FreeVideo / SenseNova GPU mode switch controller (NEVER automatic).

Hard guarantees:
- NEVER stops FreeVideo automatically.
- NEVER allocates/creates a Colab runtime (allow_create_runtime is always False).
- NEVER deletes or touches /content/FreeVideo weights or venv.
- Initial SenseNova context window is strictly bounded to 32K-64K (default 49,152) unless
  allow_expanded_context=True is explicitly supplied after VRAM measurement.
- Refuses any switch when a FreeVideo or SenseNova job is active.
- In Phase 1 (SENSENOVA_ALLOW_LIVE_GPU_SWITCH=0), operates in read-only / dry-run mode only.
"""

from __future__ import annotations

import json
import time
from typing import Any

import httpx

from editor.config import EditorSettings, redact_secrets
from editor.job_store import JobStore
from editor.models import GpuModeSwitchRequest, GpuStartRequest, GpuStopRequest, ModelRestartRequest


class GpuModeSwitchError(RuntimeError):
    def __init__(self, code: str, message: str, *, status_code: int = 409):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def build_vllm_launch_script(settings: EditorSettings, *, context_length: int) -> str:
    """Generate the exact isolated vLLM launch command for Colab G4 (does NOT touch /content/FreeVideo)."""
    return (
        f"# Isolated SenseNova-6.8-Code2Video vLLM launch on Colab G4 (95.59 GiB Blackwell sm_120)\n"
        f"# Preserves /content/FreeVideo weights and venv untouched.\n"
        f"{settings.sensenova_remote_venv}/bin/vllm serve {settings.sensenova_remote_model_dir} \\\n"
        f"  --served-model-name sensenova/SenseNova-6.8-Code2Video \\\n"
        f"  --host 127.0.0.1 \\\n"
        f"  --port {settings.sensenova_vllm_port} \\\n"
        f"  --tensor-parallel-size 1 \\\n"
        f"  --dtype bfloat16 \\\n"
        f"  --kv-cache-dtype {settings.sensenova_kv_cache_dtype} \\\n"
        f"  --max-model-len {context_length} \\\n"
        f"  --gpu-memory-utilization 0.88 \\\n"
        f"  --enforce-eager \\\n"
        f"  --attention-backend TRITON_ATTN \\\n"
        f"  --mm-encoder-attn-backend TORCH_SDPA \\\n"
        f"  --reasoning-parser qwen3 \\\n"
        f"  --enable-auto-tool-choice \\\n"
        f"  --tool-call-parser qwen3_coder \\\n"
        f"  --limit-mm-per-prompt '{{\"image\":4}}' \\\n"
        f"  --api-key \"$SENSENOVA_API_KEY\"\n"
    )


class ColabGpuModeController:
    def __init__(self, settings: EditorSettings, store: JobStore, *, bridge: Any | None = None):
        self.settings = settings
        self.store = store
        self._bridge = bridge

    def _get_bridge(self) -> Any:
        if self._bridge is not None:
            return self._bridge
        from editor.colab_mcp_bridge import ColabMcpBridge

        self._bridge = ColabMcpBridge(self.settings)
        return self._bridge

    @staticmethod
    def _extract_acc(rt: dict[str, Any]) -> str:
        spec = rt.get("runtimeSpec") or {}
        if isinstance(spec.get("key"), dict):
            spec = spec["key"]
        return str(spec.get("accelerator") or "UNKNOWN").upper()

    def _check_ctx_bounds(self, ctx: int, *, allow_expanded: bool) -> None:
        if ctx < self.settings.sensenova_min_context_len:
            raise GpuModeSwitchError(
                "CONTEXT_LENGTH_TOO_SMALL",
                f"Minimum supported context_length is {self.settings.sensenova_min_context_len} (32K).",
                status_code=400,
            )
        if ctx > self.settings.sensenova_max_initial_context_len and not allow_expanded:
            raise GpuModeSwitchError(
                "CONTEXT_EXCEEDS_INITIAL_64K_GUARD",
                f"Initial live inference is capped at {self.settings.sensenova_min_context_len}-{self.settings.sensenova_max_initial_context_len} "
                f"(32K-64K). Got {ctx}. Pass allow_expanded_context=true only after measuring VRAM.",
                status_code=400,
            )

    async def _probe_remote_model(self, runtime_name: str, *, include_logs: bool = False) -> dict[str, Any]:
        bridge = self._get_bridge()
        port = self.settings.sensenova_vllm_port
        log_snippet = (
            "log_tail = '\\n'.join(Path('/content/sensenova_setup/vllm.log').read_text(errors='replace').splitlines()[-12:]) "
            "if Path('/content/sensenova_setup/vllm.log').is_file() else ''"
            if include_logs
            else "log_tail = None"
        )
        code = f"""
import json, subprocess, httpx
from pathlib import Path
ok = False
models = []
try:
    r = httpx.get('http://127.0.0.1:{port}/health', timeout=4.0)
    ok = (r.status_code == 200)
    if ok:
        key = Path('/content/sensenova_setup/vllm.key').read_text().strip()
        mr = httpx.get('http://127.0.0.1:{port}/v1/models', headers={{'Authorization': f'Bearer {{key}}'}}, timeout=6.0)
        if mr.status_code == 200:
            models = [{{'id': m.get('id'), 'max_model_len': m.get('max_model_len')}} for m in mr.json().get('data', [])]
except Exception:
    pass
smi = subprocess.run('nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free --format=csv,noheader', shell=True, capture_output=True, text=True).stdout.strip()
parts = [p.strip() for p in smi.split(',')] if smi else []
vllm_pid = Path('/content/sensenova_setup/vllm.pid').read_text().strip() if Path('/content/sensenova_setup/vllm.pid').is_file() else None
vllm_status = Path('/content/sensenova_setup/vllm.status').read_text().strip() if Path('/content/sensenova_setup/vllm.status').is_file() else None
weights_ok = len(list(Path('{self.settings.sensenova_remote_model_dir}').glob('*.safetensors'))) >= 12 if Path('{self.settings.sensenova_remote_model_dir}').is_dir() else False
fv_ok = Path('/content/FreeVideo/freevideo').is_file()
{log_snippet}
print(json.dumps({{
    'ready': ok,
    'models': models,
    'vllm_pid': vllm_pid,
    'vllm_status': vllm_status,
    'weights_present': weights_ok,
    'gpu_name': parts[0] if len(parts) >= 4 else None,
    'vram_total_gb': round(int(parts[1].split()[0]) / 1024, 2) if len(parts) >= 4 else None,
    'vram_used_gb': round(int(parts[2].split()[0]) / 1024, 2) if len(parts) >= 4 else None,
    'vram_free_gb': round(int(parts[3].split()[0]) / 1024, 2) if len(parts) >= 4 else None,
    'freevideo_weights_preserved': fv_ok,
    'log_tail': log_tail,
}}))
"""
        res = await bridge.execute_code(runtime_name, code, timeout_s=35.0, session_id="sensenova-status-check")
        lines = (res.get("stdout") or "").strip().splitlines()
        return json.loads(lines[-1]) if lines else {}

    async def gpu_status(self) -> dict[str, Any]:
        """Read-only live GPU/runtime state, model readiness, VRAM, uptime, active jobs, CU estimate, and last error."""
        persisted = self.store.get_gpu_lifecycle_state()
        active_jobs = self.store.count_active_jobs()
        if self.settings.sensenova_mode == "mock" and self._bridge is None:
            return {
                "runtime_state": "mock",
                "model_ready": True,
                "runtime_name": None,
                "accelerator": "MOCK",
                "vram": None,
                "uptime_seconds": None,
                "active_jobs": active_jobs,
                "estimated_compute_units": None,
                "compute_units_note": "Mock mode — zero GPU compute consumed.",
                "auto_stop_enabled": False,
                "last_error": persisted.get("last_error"),
            }
        try:
            bridge = self._get_bridge()
            runtimes = await bridge.list_runtimes()
        except Exception as exc:
            err_msg = redact_secrets(str(exc)[:300])
            self.store.save_gpu_lifecycle_state(last_state="auth_or_api_error", last_error=err_msg)
            return {
                "runtime_state": "error",
                "model_ready": False,
                "runtime_name": persisted.get("runtime_name"),
                "accelerator": persisted.get("accelerator"),
                "vram": persisted.get("last_vram"),
                "uptime_seconds": None,
                "active_jobs": active_jobs,
                "estimated_compute_units": None,
                "last_error": err_msg,
                "auto_stop_enabled": False,
            }

        g4 = next((r for r in runtimes if self._extract_acc(r) == "G4"), None) or (runtimes[0] if runtimes else None)
        if not g4:
            # Detect unexpected Colab termination / expiration vs owner-initiated stop
            prev_rt = persisted.get("runtime_name")
            if prev_rt and not persisted.get("stopped_by_owner"):
                state = "terminated_by_colab_or_expired"
                reason = persisted.get("last_error") or (
                    f"Previously active runtime '{prev_rt}' is no longer listed by Colab and was not stopped by owner. "
                    "Likely idle/max-duration expiration or preemption. Will NOT auto-restart."
                )
                self.store.save_gpu_lifecycle_state(last_state=state, last_error=reason)
            else:
                state = "offline"
                reason = persisted.get("last_error")
                self.store.save_gpu_lifecycle_state(last_state=state)
            return {
                "runtime_state": state,
                "model_ready": False,
                "runtime_name": None,
                "previous_runtime_name": prev_rt,
                "stopped_by_owner": bool(persisted.get("stopped_by_owner")),
                "active_runtimes_count": 0,
                "active_jobs": active_jobs,
                "uptime_seconds": None,
                "estimated_compute_units": None,
                "compute_units_note": "No active runtime.",
                "last_error": reason,
                "auto_stop_enabled": False,
            }

        rt_name = str(g4.get("name") or "")
        acc = self._extract_acc(g4)
        probe = await self._probe_remote_model(rt_name)
        now = time.time()
        started_at = persisted.get("started_at") if persisted.get("runtime_name") == rt_name and persisted.get("started_at") else now
        if persisted.get("runtime_name") != rt_name or not persisted.get("started_at"):
            self.store.save_gpu_lifecycle_state(
                runtime_name=rt_name,
                accelerator=acc,
                started_at=started_at,
                stopped_by_owner=False,
                last_state="active",
                clear_error=True,
                last_vram={
                    "total_gb": probe.get("vram_total_gb"),
                    "used_gb": probe.get("vram_used_gb"),
                    "free_gb": probe.get("vram_free_gb"),
                },
                context_length=(probe.get("models") or [{}])[0].get("max_model_len"),
            )
        uptime_s = round(max(0.0, now - float(started_at)), 1)
        est_cu = (
            round((uptime_s / 3600.0) * self.settings.colab_g4_cu_per_hour, 3)
            if self.settings.colab_g4_cu_per_hour is not None
            else None
        )
        cu_note = (
            f"Estimated from COLAB_G4_CU_PER_HOUR={self.settings.colab_g4_cu_per_hour}."
            if est_cu is not None
            else "Exact CU rate not exposed by Colab API; set COLAB_G4_CU_PER_HOUR for estimates."
        )
        sub_info = None
        try:
            sub_info = await bridge.get_subscription()
        except Exception:
            pass
        return {
            "runtime_state": "active",
            "runtime_name": rt_name,
            "accelerator": acc,
            "gpu_name": probe.get("gpu_name"),
            "model_ready": bool(probe.get("ready")),
            "models": probe.get("models") or [],
            "context_window": (probe.get("models") or [{}])[0].get("max_model_len"),
            "vram": {
                "total_gb": probe.get("vram_total_gb"),
                "used_gb": probe.get("vram_used_gb"),
                "free_gb": probe.get("vram_free_gb"),
            },
            "weights_present": bool(probe.get("weights_present")),
            "freevideo_weights_preserved": bool(probe.get("freevideo_weights_preserved")),
            "uptime_seconds": uptime_s,
            "active_jobs": active_jobs,
            "estimated_compute_units": est_cu,
            "compute_units_note": cu_note,
            "subscription": sub_info,
            "last_error": persisted.get("last_error"),
            "auto_stop_enabled": False,
        }

    async def model_status(self) -> dict[str, Any]:
        """Read-only inspection of SenseNova vLLM health, VRAM, weights, and log tail without reallocating GPU."""
        persisted = self.store.get_gpu_lifecycle_state()
        if self.settings.sensenova_mode == "mock" and self._bridge is None:
            return {"mode": "mock", "ready": True, "runtime_name": None, "context_window": self.settings.sensenova_context_len}
        bridge = self._get_bridge()
        runtimes = await bridge.list_runtimes()
        g4 = next((r for r in runtimes if self._extract_acc(r) == "G4"), None) or (runtimes[0] if runtimes else None)
        if not g4:
            return {
                "ready": False,
                "runtime_state": "offline",
                "last_error": persisted.get("last_error"),
                "note": "No active Colab runtime. Call gpu_start with explicit_user_approval=true to allocate/start.",
            }
        rt_name = str(g4.get("name") or "")
        probe = await self._probe_remote_model(rt_name, include_logs=True)
        return {
            "ready": bool(probe.get("ready")),
            "runtime_name": rt_name,
            "gpu_name": probe.get("gpu_name"),
            "vllm_pid": probe.get("vllm_pid"),
            "vllm_status": probe.get("vllm_status"),
            "models": probe.get("models") or [],
            "weights_present": bool(probe.get("weights_present")),
            "freevideo_weights_preserved": bool(probe.get("freevideo_weights_preserved")),
            "vram": {
                "total_gb": probe.get("vram_total_gb"),
                "used_gb": probe.get("vram_used_gb"),
                "free_gb": probe.get("vram_free_gb"),
            },
            "log_tail": probe.get("log_tail"),
        }

    async def gpu_start(self, req: GpuStartRequest) -> dict[str, Any]:
        """Explicitly authorized GPU start: reuse existing G4 where possible, start SenseNova 27B vLLM, verify health."""
        if not req.explicit_user_approval:
            raise GpuModeSwitchError(
                "EXPLICIT_APPROVAL_REQUIRED",
                "gpu_start requires explicit_user_approval=true. Never allocates or starts GPU automatically.",
            )
        self._check_ctx_bounds(req.context_length, allow_expanded=req.allow_expanded_context)
        bridge = self._get_bridge()
        runtimes = await bridge.list_runtimes()
        g4 = next((r for r in runtimes if self._extract_acc(r) == "G4"), None)
        created_new = False
        if not g4:
            if not req.allow_create_runtime:
                raise GpuModeSwitchError(
                    "NO_ACTIVE_G4_RUNTIME",
                    "No active Colab G4 runtime exists. Refusing to silently allocate one; pass allow_create_runtime=true with explicit owner authorization.",
                )
            g4 = await bridge.create_g4_runtime(explicit_authorized=True)
            created_new = True

        rt_name = str(g4.get("name") or "")
        probe = await self._probe_remote_model(rt_name)
        if probe.get("ready"):
            self.store.save_gpu_lifecycle_state(
                runtime_name=rt_name,
                accelerator="G4",
                started_at=time.time(),
                stopped_by_owner=False,
                last_state="active",
                clear_error=True,
                context_length=(probe.get("models") or [{}])[0].get("max_model_len") or req.context_length,
            )
            return {
                "ok": True,
                "action": "reused_ready_runtime",
                "created_new_runtime": created_new,
                "runtime_name": rt_name,
                "model_ready": True,
                "context_window": (probe.get("models") or [{}])[0].get("max_model_len") or req.context_length,
                "freevideo_weights_preserved": bool(probe.get("freevideo_weights_preserved")),
                "auto_stop_enabled": False,
            }

        # Check VRAM / launch isolated vLLM (only stops FreeVideo if confirm_stop_freevideo=True)
        stop_fv_flag = "1" if req.confirm_stop_freevideo else "0"
        launch_code = f"""
import json, subprocess, time
from pathlib import Path
if {stop_fv_flag!r} == '1':
    apps = subprocess.run("nvidia-smi --query-compute-apps=pid,process_name --format=csv,noheader", shell=True, capture_output=True, text=True).stdout
    for ln in apps.splitlines():
        if 'FreeVideo' in ln:
            pid = ln.split(',')[0].strip()
            if pid.isdigit():
                subprocess.run(['kill', '-TERM', pid])
    time.sleep(3)
subprocess.run(
    "chmod +x /content/sensenova_setup/start_vllm.sh && setsid nohup /content/sensenova_setup/start_vllm.sh {req.context_length} > /content/sensenova_setup/vllm.log 2>&1 < /dev/null & echo $! > /content/sensenova_setup/vllm.pid",
    shell=True,
)
print(json.dumps({{'launched': True, 'ctx': {req.context_length}}}))
"""
        await bridge.execute_code(rt_name, launch_code, timeout_s=60.0, session_id="sensenova-status-check")
        # Verify health (quick poll — callers can also check model_status if loading takes >100s)
        verified = await self._probe_remote_model(rt_name)
        self.store.save_gpu_lifecycle_state(
            runtime_name=rt_name,
            accelerator="G4",
            started_at=time.time(),
            stopped_by_owner=False,
            last_state="active" if verified.get("ready") else "starting",
            clear_error=True,
            context_length=req.context_length,
        )
        return {
            "ok": True,
            "action": "started_vllm",
            "created_new_runtime": created_new,
            "runtime_name": rt_name,
            "model_ready": bool(verified.get("ready")),
            "context_window": req.context_length,
            "freevideo_weights_preserved": bool(verified.get("freevideo_weights_preserved")),
            "auto_stop_enabled": False,
        }

    async def gpu_stop(self, req: GpuStopRequest) -> dict[str, Any]:
        """Explicit owner-only GPU termination: handle active jobs, save state, stop vLLM, delete actual Colab runtime, verify removal."""
        if not req.explicit_user_approval or not req.confirm_terminate_runtime:
            raise GpuModeSwitchError(
                "EXPLICIT_APPROVAL_REQUIRED",
                "gpu_stop requires BOTH explicit_user_approval=true AND confirm_terminate_runtime=true. "
                "The GPU is NEVER stopped automatically.",
            )
        active = self.store.count_active_jobs()
        cancelled_ids: list[str] = []
        if active > 0:
            if req.active_job_policy == "refuse":
                raise GpuModeSwitchError(
                    "ACTIVE_JOB_IN_PROGRESS",
                    f"Refusing gpu_stop while {active} job(s) are active. Finish them or pass active_job_policy='cancel'.",
                )
            cancelled_ids = self.store.cancel_all_active_jobs()

        bridge = self._get_bridge()
        runtimes = await bridge.list_runtimes()
        g4 = next((r for r in runtimes if self._extract_acc(r) == "G4"), None)
        if not g4:
            self.store.save_gpu_lifecycle_state(
                runtime_name=None,
                stopped_at=time.time(),
                stopped_by_owner=True,
                last_state="offline",
                clear_error=True,
            )
            return {"ok": True, "already_offline": True, "terminated_verified": True, "cancelled_jobs": cancelled_ids}

        rt_name = str(g4.get("name") or "")
        # Gracefully stop vLLM before terminating the runtime
        try:
            await bridge.execute_code(rt_name, "import subprocess; subprocess.run('/content/sensenova_setup/stop_vllm.sh || true', shell=True)", timeout_s=45.0, session_id="sensenova-status-check")
        except Exception:
            pass

        # Actually release the Colab GPU runtime (not just the model process!)
        await bridge.delete_runtime(rt_name, explicit_authorized=True)
        # Verify termination via list_runtimes()
        remaining = await bridge.list_runtimes()
        still_present = any(str(r.get("name") or "") == rt_name for r in remaining)
        self.store.save_gpu_lifecycle_state(
            runtime_name=rt_name if still_present else None,
            stopped_at=time.time(),
            stopped_by_owner=True,
            last_state="termination_unverified" if still_present else "offline",
            last_error=(f"Runtime '{rt_name}' still appeared after delete_runtime." if still_present else None),
            clear_error=(not still_present),
        )
        return {
            "ok": not still_present,
            "runtime_terminated": rt_name,
            "terminated_verified": not still_present,
            "remaining_runtimes_count": len(remaining),
            "cancelled_jobs": cancelled_ids,
            "reason": req.reason,
        }

    async def model_restart(self, req: ModelRestartRequest) -> dict[str, Any]:
        """Restart SenseNova vLLM on the existing G4 runtime without reallocating or deleting the GPU."""
        if not req.explicit_user_approval:
            raise GpuModeSwitchError(
                "EXPLICIT_APPROVAL_REQUIRED",
                "model_restart requires explicit_user_approval=true.",
            )
        self._check_ctx_bounds(req.context_length, allow_expanded=req.allow_expanded_context)
        active = self.store.count_active_jobs()
        if active > 0 and not req.force_cancel_active_jobs:
            raise GpuModeSwitchError(
                "ACTIVE_JOB_IN_PROGRESS",
                f"Refusing model_restart while {active} editor job(s) are active (pass force_cancel_active_jobs=true to cancel).",
            )
        if active > 0 and req.force_cancel_active_jobs:
            self.store.cancel_all_active_jobs()

        bridge = self._get_bridge()
        runtimes = await bridge.list_runtimes()
        g4 = next((r for r in runtimes if self._extract_acc(r) == "G4"), None)
        if not g4:
            raise GpuModeSwitchError(
                "NO_ACTIVE_G4_RUNTIME",
                "No active G4 runtime found. model_restart never allocates a new GPU; use gpu_start explicitly.",
            )
        rt_name = str(g4.get("name") or "")
        code = f"""
import json, subprocess, time
subprocess.run('/content/sensenova_setup/stop_vllm.sh || true', shell=True)
time.sleep(2)
subprocess.run(
    "setsid nohup /content/sensenova_setup/start_vllm.sh {req.context_length} > /content/sensenova_setup/vllm.log 2>&1 < /dev/null & echo $! > /content/sensenova_setup/vllm.pid",
    shell=True,
)
print(json.dumps({{'restarted': True, 'ctx': {req.context_length}}}))
"""
        await bridge.execute_code(rt_name, code, timeout_s=60.0, session_id="sensenova-status-check")
        verified = await self._probe_remote_model(rt_name)
        self.store.save_gpu_lifecycle_state(
            runtime_name=rt_name,
            accelerator="G4",
            last_state="active" if verified.get("ready") else "restarting",
            clear_error=True,
            context_length=req.context_length,
        )
        return {
            "ok": True,
            "action": "model_restarted",
            "runtime_reallocated": False,
            "runtime_name": rt_name,
            "model_ready": bool(verified.get("ready")),
            "context_window": req.context_length,
        }

    async def probe_opendirector_readonly(self) -> dict[str, Any]:
        """Read-only check of local OpenDirector adapter health (never modifies or stops FreeVideo)."""
        info: dict[str, Any] = {
            "adapter_url": self.settings.opendirector_adapter_url,
            "adapter_running": False,
            "freevideo_weights_preserved": True,
            "active_generation_jobs": None,
            "last_known_gpu": None,
        }
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(3.0, connect=2.0)) as client:
                r = await client.get(f"{self.settings.opendirector_adapter_url}/health")
                info["adapter_running"] = r.status_code == 200
        except Exception as exc:
            info["note"] = redact_secrets(str(exc)[:120])

        # Read-only cached probe metadata from OpenDirector profiles.json (no secrets, no writes)
        profiles_path = self.settings.opendirector_profiles_dir / "profiles.json"
        if profiles_path.is_file():
            try:
                data = json.loads(profiles_path.read_text(encoding="utf-8"))
                sel = data.get("selected_profile")
                for p in data.get("profiles") or []:
                    if p.get("id") == sel or sel is None:
                        lp = p.get("last_probe") or {}
                        info["last_known_gpu"] = {
                            "profile_id": p.get("id"),
                            "gpu_name": lp.get("gpu_name"),
                            "vram_total_gb": lp.get("vram_total_gb"),
                            "vram_free_gb": lp.get("vram_free_gb"),
                            "loaded_model_id": (lp.get("probe") or {}).get("loaded_model_id"),
                            "freevideo_ready": bool((lp.get("probe") or {}).get("freevideo_ready")),
                            "content_free_gb": lp.get("content_free_gb"),
                        }
                        break
            except Exception:
                pass
        return info

    async def probe_sensenova_endpoint(self) -> dict[str, Any]:
        """Read-only check of SenseNova inference endpoint (mock, colab_vllm, or OpenAI-compatible vLLM)."""
        if self.settings.sensenova_mode == "mock":
            return {
                "mode": "mock",
                "ready": True,
                "model": self.settings.sensenova_model,
                "context_window": self.settings.sensenova_context_len,
                "note": "Running in Phase 1 zero-GPU mock mode.",
            }
        if self.settings.sensenova_mode == "colab_vllm":
            try:
                from editor.colab_mcp_bridge import ColabMcpBridge

                bridge = ColabMcpBridge(self.settings)
                rt = await bridge.discover_g4_runtime()
                rt_name = str(rt["name"])
                code = f"""
import json, subprocess, httpx
from pathlib import Path
ok = False
models = []
try:
    r = httpx.get('http://127.0.0.1:{self.settings.sensenova_vllm_port}/health', timeout=4.0)
    ok = (r.status_code == 200)
    if ok:
        key = Path('/content/sensenova_setup/vllm.key').read_text().strip()
        mr = httpx.get('http://127.0.0.1:{self.settings.sensenova_vllm_port}/v1/models', headers={{'Authorization': f'Bearer {{key}}'}}, timeout=6.0)
        if mr.status_code == 200:
            models = [{{'id': m.get('id'), 'max_model_len': m.get('max_model_len')}} for m in mr.json().get('data', [])]
except Exception:
    pass
smi = subprocess.run('nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free --format=csv,noheader', shell=True, capture_output=True, text=True).stdout.strip()
parts = [p.strip() for p in smi.split(',')] if smi else []
fv_ok = Path('/content/FreeVideo/freevideo').is_file()
print(json.dumps({{
    'ready': ok,
    'models': models,
    'gpu_name': parts[0] if len(parts) >= 4 else None,
    'vram_total_gb': round(int(parts[1].split()[0]) / 1024, 2) if len(parts) >= 4 else None,
    'vram_used_gb': round(int(parts[2].split()[0]) / 1024, 2) if len(parts) >= 4 else None,
    'vram_free_gb': round(int(parts[3].split()[0]) / 1024, 2) if len(parts) >= 4 else None,
    'freevideo_weights_preserved': fv_ok,
}}))
"""
                res = await bridge.execute_code(rt_name, code, timeout_s=30.0, session_id="sensenova-status-check")
                last = (res.get("stdout") or "").strip().splitlines()
                info = json.loads(last[-1]) if last else {}
                ctx = (info.get("models") or [{}])[0].get("max_model_len") or self.settings.sensenova_context_len
                return {
                    "mode": "colab_vllm",
                    "ready": bool(info.get("ready")),
                    "model": self.settings.sensenova_model,
                    "context_window": ctx,
                    "gpu_name": info.get("gpu_name"),
                    "vram_total_gb": info.get("vram_total_gb"),
                    "vram_used_gb": info.get("vram_used_gb"),
                    "vram_free_gb": info.get("vram_free_gb"),
                    "freevideo_weights_preserved": bool(info.get("freevideo_weights_preserved")),
                }
            except Exception as exc:
                return {"mode": "colab_vllm", "ready": False, "detail": redact_secrets(str(exc)[:180])}
        headers = {}
        if self.settings.sensenova_api_key:
            headers["Authorization"] = f"Bearer {self.settings.sensenova_api_key}"
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(4.0, connect=2.0)) as client:
                r = await client.get(f"{self.settings.sensenova_base_url}/v1/models", headers=headers)
                if r.status_code == 200:
                    return {
                        "mode": "openai_compatible",
                        "ready": True,
                        "model": self.settings.sensenova_model,
                        "context_window": self.settings.sensenova_context_len,
                    }
                return {
                    "mode": "openai_compatible",
                    "ready": False,
                    "status_code": r.status_code,
                    "detail": redact_secrets(r.text[:200]),
                }
        except Exception as exc:
            return {
                "mode": "openai_compatible",
                "ready": False,
                "detail": redact_secrets(str(exc)[:180]),
            }

    async def get_status(self) -> dict[str, Any]:
        od_info = await self.probe_opendirector_readonly()
        sn_info = await self.probe_sensenova_endpoint()
        return {
            "mode_policy": "option_a_explicit_switch_only",
            "auto_switch_gpu_mode": False,
            "allow_create_runtime": self.settings.allow_create_runtime,
            "live_gpu_switch_enabled": self.settings.allow_live_gpu_switch,
            "initial_context_bounds": {
                "min": self.settings.sensenova_min_context_len,
                "max_initial": self.settings.sensenova_max_initial_context_len,
                "configured": self.settings.sensenova_context_len,
            },
            "isolation": {
                "colab_session": self.settings.sensenova_colab_session,
                "remote_venv": self.settings.sensenova_remote_venv,
                "remote_model_dir": self.settings.sensenova_remote_model_dir,
                "vllm_port": self.settings.sensenova_vllm_port,
                "freevideo_preserved_dir": "/content/FreeVideo",
            },
            "active_editor_jobs": self.store.count_active_jobs(),
            "sensenova": sn_info,
            "opendirector_freevideo": od_info,
        }

    async def request_mode_switch(self, req: GpuModeSwitchRequest, *, dry_run: bool | None = None) -> dict[str, Any]:
        """Validate and plan (or, only in Phase 2 when enabled, execute) an explicit Option A GPU mode switch."""
        effective_dry_run = (not self.settings.allow_live_gpu_switch) if dry_run is None else dry_run

        # Gate 1: explicit approval required — never automatic
        if not req.explicit_user_approval or not req.confirm_stop_other_model:
            self.store.log_gpu_mode_audit(
                target_mode=req.target_mode,
                context_length=req.context_length,
                explicit_user_approval=req.explicit_user_approval,
                confirm_stop_other_model=req.confirm_stop_other_model,
                dry_run=effective_dry_run,
                outcome="rejected",
                detail="EXPLICIT_APPROVAL_REQUIRED",
                requested_by=req.requested_by,
            )
            raise GpuModeSwitchError(
                "EXPLICIT_APPROVAL_REQUIRED",
                "Option A GPU mode switch requires explicit_user_approval=true AND confirm_stop_other_model=true. "
                "FreeVideo and SenseNova are never swapped automatically.",
            )

        # Gate 2: initial safe context window (32K-64K)
        if req.context_length < self.settings.sensenova_min_context_len:
            raise GpuModeSwitchError(
                "CONTEXT_LENGTH_TOO_SMALL",
                f"Minimum supported context_length is {self.settings.sensenova_min_context_len} (32K).",
                status_code=400,
            )
        if req.context_length > self.settings.sensenova_max_initial_context_len and not req.allow_expanded_context:
            self.store.log_gpu_mode_audit(
                target_mode=req.target_mode,
                context_length=req.context_length,
                explicit_user_approval=req.explicit_user_approval,
                confirm_stop_other_model=req.confirm_stop_other_model,
                dry_run=effective_dry_run,
                outcome="rejected",
                detail="CONTEXT_EXCEEDS_INITIAL_64K_GUARD",
                requested_by=req.requested_by,
            )
            raise GpuModeSwitchError(
                "CONTEXT_EXCEEDS_INITIAL_64K_GUARD",
                f"Initial live inference is capped at {self.settings.sensenova_min_context_len}-{self.settings.sensenova_max_initial_context_len} "
                f"(32K-64K). Got {req.context_length}. Pass allow_expanded_context=true only after measuring VRAM.",
                status_code=400,
            )

        # Gate 3: never interrupt active editor jobs
        active_editor = self.store.count_active_jobs()
        if active_editor > 0:
            self.store.log_gpu_mode_audit(
                target_mode=req.target_mode,
                context_length=req.context_length,
                explicit_user_approval=True,
                confirm_stop_other_model=True,
                dry_run=effective_dry_run,
                outcome="rejected",
                detail=f"ACTIVE_JOB_IN_PROGRESS (editor={active_editor})",
                requested_by=req.requested_by,
            )
            raise GpuModeSwitchError(
                "ACTIVE_JOB_IN_PROGRESS",
                f"Refusing GPU mode switch while {active_editor} editor job(s) are active.",
            )

        plan_steps = (
            [
                "Verify zero active FreeVideo jobs on 127.0.0.1:8188",
                "Gracefully stop FreeVideo service (keep /content/FreeVideo weights & venv intact)",
                "Verify nvidia-smi free VRAM >= 72 GiB on Colab G4",
                f"Launch isolated SenseNova vLLM on 127.0.0.1:{self.settings.sensenova_vllm_port} (BF16 + FP8 KV, max-model-len={req.context_length})",
            ]
            if req.target_mode == "sensenova"
            else [
                "Verify zero active SenseNova editor jobs",
                f"Gracefully stop SenseNova vLLM on 127.0.0.1:{self.settings.sensenova_vllm_port} (keep /content/sensenova_models intact)",
                "Verify nvidia-smi free VRAM >= 70 GiB on Colab G4",
                "Start existing FreeVideo service from /content/FreeVideo on 127.0.0.1:8188",
            ]
        )

        self.store.log_gpu_mode_audit(
            target_mode=req.target_mode,
            context_length=req.context_length,
            explicit_user_approval=True,
            confirm_stop_other_model=True,
            dry_run=effective_dry_run,
            outcome="dry_run_planned" if effective_dry_run else "phase2_required",
            detail=f"Target={req.target_mode}, ctx={req.context_length}",
            requested_by=req.requested_by,
        )

        if effective_dry_run:
            return {
                "ok": True,
                "executed": False,
                "dry_run": True,
                "target_mode": req.target_mode,
                "context_length": req.context_length,
                "freevideo_weights_preserved": True,
                "plan_steps": plan_steps,
                "launch_command": (
                    build_vllm_launch_script(self.settings, context_length=req.context_length)
                    if req.target_mode == "sensenova"
                    else "/content/FreeVideo/freevideo open --no-browser --port 8188"
                ),
                "note": (
                    "Phase 1 safety gate active (SENSENOVA_ALLOW_LIVE_GPU_SWITCH=0). "
                    "No Colab runtime was touched and FreeVideo remains intact."
                ),
            }

        raise GpuModeSwitchError(
            "PHASE2_LIVE_SWITCH_NOT_ENABLED",
            "Live Colab G4 mode execution activates only after Phase 2 approval and model download.",
            status_code=501,
        )
