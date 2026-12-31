"""Tests for NVIDIA EGL hardware verification and software fallback rejection."""

from __future__ import annotations

import pytest

from colab_render.remote_worker import (
    HardwareAccelerationError,
    build_remote_worker_script,
    verify_nvidia_egl_info,
)


@pytest.mark.parametrize(
    ("smi", "vendor", "renderer"),
    [
        ("Tesla T4, 535.104.05, 15360 MiB", "NVIDIA Corporation", "Tesla T4/PCIe/SSE2"),
        ("NVIDIA L4, 550.54.15, 23034 MiB", "NVIDIA Corporation", "NVIDIA L4/PCIe/SSE2"),
        ("NVIDIA A100-SXM4-40GB, 535.104.05, 40960 MiB", "NVIDIA Corporation", "NVIDIA A100-SXM4-40GB/PCIe/SSE2"),
        ("NVIDIA H100 80GB HBM3, 550.54.15, 81559 MiB", "NVIDIA Corporation", "NVIDIA H100 80GB HBM3/PCIe/SSE2"),
    ],
)
def test_verify_nvidia_egl_accepts_hardware_gpus(smi: str, vendor: str, renderer: str):
    res = verify_nvidia_egl_info(smi, vendor, renderer, "4.6.0 NVIDIA")
    assert "NVIDIA" in res["gl_vendor"]


@pytest.mark.parametrize(
    ("smi", "vendor", "renderer"),
    [
        ("Tesla T4, 535.104.05, 15360 MiB", "Mesa", "llvmpipe (LLVM 15.0.7, 256 bits)"),
        ("Tesla T4, 535.104.05, 15360 MiB", "Google Inc. (Google)", "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))"),
        ("Tesla T4, 535.104.05, 15360 MiB", "Mesa", "softpipe"),
        ("Tesla T4, 535.104.05, 15360 MiB", "Mesa/X.org", "swrast"),
        ("", "NVIDIA Corporation", "Tesla T4/PCIe/SSE2"),
        ("NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.", "NVIDIA Corporation", "Tesla T4"),
    ],
)
def test_verify_nvidia_egl_rejects_software_fallbacks(smi: str, vendor: str, renderer: str):
    with pytest.raises(HardwareAccelerationError):
        verify_nvidia_egl_info(smi, vendor, renderer)


def test_generated_worker_script_contains_required_safeguards():
    script = build_remote_worker_script(
        job_id="job-123",
        transfer_mode="drive",
        expected_frames=1226,
        max_job_seconds=1800,
    )
    compile(script, "<remote_worker>", "exec")
    assert 'backend="egl"' in script
    assert "nvidia-smi" in script
    assert "llvmpipe" in script
    assert "google.colab" in script
    assert "colab_runtime.unassign()" in script
    assert "threading.Timer" in script
    assert "output.sha256" in script
    assert "ffprobe" in script
