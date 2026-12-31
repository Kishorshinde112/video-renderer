"""Single-command CLI for Colab GPU rendering of Studio V4."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from colab_render.config import (
    SUPPORTED_GPUS,
    SUPPORTED_TRANSFER_MODES,
    ColabRenderConfig,
)
from colab_render.credentials import redact_secrets
from colab_render.orchestrator import ColabRenderOrchestrator
from colab_render.diagnostics import DIAGNOSTIC_PROBES, ColabDiagnosticRunner


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="render-colab",
        description="Orchestrate Universal AI Video Studio V4 GPU rendering on Google Colab via REST API.",
    )
    sub = parser.add_subparsers(dest="command")

    def add_render_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("--board", type=Path, default=Path("/data/video-studio/v4/board.json"))
        p.add_argument("--gpu", choices=SUPPORTED_GPUS, default="T4")
        p.add_argument("--high-mem", action="store_true")
        p.add_argument("--transfer", choices=SUPPORTED_TRANSFER_MODES, default="drive")
        p.add_argument("--timeout", type=int, default=3600)
        p.add_argument("--retrieval-timeout", type=int, default=120)
        p.add_argument("--output-dir", type=Path, default=None)
        p.add_argument("--adc-path", type=Path, default=None)
        p.add_argument("--access-token-file", type=Path, default=None)
        p.add_argument("--t4-only", action="store_true")
        p.add_argument("--no-retry", action="store_true")
        p.add_argument("--no-gpu-upgrade", action="store_true", default=True)
        p.add_argument("--wipe-ephemeral-token", action="store_true")
        p.add_argument("--dry-run", action="store_true")

    add_render_args(parser)

    run_p = sub.add_parser("run", help="Package and render a V4 board on a Colab GPU.")
    add_render_args(run_p)

    rec_p = sub.add_parser("recover", help="Recover outputs after InstaBox auto-suspend and reap stale owned runtimes.")
    rec_p.add_argument("--adc-path", type=Path, default=None)
    rec_p.add_argument("--access-token-file", type=Path, default=None)

    st_p = sub.add_parser("status", help="Show status for a single job ID.")
    st_p.add_argument("job_id")

    diag_p = sub.add_parser("diagnose", help="Run CPU-only Jupyter REST & WebSocket communication diagnostics.")
    diag_p.add_argument("--cpu-only", action="store_true", default=True)
    diag_p.add_argument("--probe", action="append", choices=list(DIAGNOSTIC_PROBES), default=None)
    diag_p.add_argument("--timeout", type=int, default=300)
    diag_p.add_argument("--heartbeat-seconds", type=int, default=90)
    diag_p.add_argument("--heartbeat-interval", type=int, default=10)
    diag_p.add_argument("--adc-path", type=Path, default=None)
    diag_p.add_argument("--access-token-file", type=Path, default=None)
    diag_p.add_argument("--wipe-ephemeral-token", action="store_true")
    diag_p.add_argument("--dry-run", action="store_true")

    sub.add_parser("list", help="List recent Colab render jobs.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    adc_path = getattr(args, "adc_path", None)
    access_token_file = getattr(args, "access_token_file", None)
    cfg = ColabRenderConfig(adc_path=adc_path, access_token_file=access_token_file)
    orch = ColabRenderOrchestrator(config=cfg)

    cmd = args.command
    if cmd == "list":
        jobs = [redact_secrets(j.to_dict()) for j in orch.job_store.list_jobs()]
        print(json.dumps({"jobs": jobs}, indent=2))
        return 0

    if cmd == "status":
        job = orch.job_store.load(args.job_id)
        if not job:
            print(json.dumps({"error": f"Job not found: {args.job_id}"}), file=sys.stderr)
            return 1
        print(json.dumps(redact_secrets(job.to_dict()), indent=2))
        return 0

    if cmd == "diagnose":
        runner = ColabDiagnosticRunner(config=cfg)
        if args.dry_run:
            summary = runner.dry_run(
                cpu_only=args.cpu_only,
                probes=args.probe,
                timeout_s=args.timeout,
                heartbeat_seconds=args.heartbeat_seconds,
                heartbeat_interval=args.heartbeat_interval,
                wipe_ephemeral_token=args.wipe_ephemeral_token,
            )
            print(json.dumps(redact_secrets(summary), indent=2))
            return 0
        res = runner.run(
            cpu_only=args.cpu_only,
            probes=args.probe,
            timeout_s=args.timeout,
            heartbeat_seconds=args.heartbeat_seconds,
            heartbeat_interval=args.heartbeat_interval,
            wipe_ephemeral_token=args.wipe_ephemeral_token,
        )
        print(json.dumps(redact_secrets(res), indent=2))
        return 0 if res.get("status") == "PASSED" else 1

    if cmd == "recover":
        res = orch.recover_jobs(reap_only=False)
        print(json.dumps(redact_secrets(res), indent=2))
        return 0

    if args.dry_run:
        summary = orch.dry_run(
            board_path=args.board,
            gpu=args.gpu,
            high_mem=args.high_mem,
            transfer_mode=args.transfer,
            timeout_s=args.timeout,
            retrieval_timeout_s=args.retrieval_timeout,
            output_dir=args.output_dir,
            t4_only=args.t4_only,
            no_retry=args.no_retry,
            no_gpu_upgrade=args.no_gpu_upgrade,
            wipe_ephemeral_token=args.wipe_ephemeral_token,
        )
        print(json.dumps(redact_secrets(summary), indent=2))
        return 0

    result = orch.run_job(
        board_path=args.board,
        gpu=args.gpu,
        high_mem=args.high_mem,
        transfer_mode=args.transfer,
        timeout_s=args.timeout,
        retrieval_timeout_s=args.retrieval_timeout,
        output_dir=args.output_dir,
        t4_only=args.t4_only,
        no_retry=args.no_retry,
        no_gpu_upgrade=args.no_gpu_upgrade,
        wipe_ephemeral_token=args.wipe_ephemeral_token,
    )
    print(json.dumps(redact_secrets(result.summary), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
