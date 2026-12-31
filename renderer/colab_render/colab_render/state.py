"""Durable atomic job state tracking for crash and auto-suspend recovery."""

from __future__ import annotations

import datetime as dt
import json
import os
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from colab_render.credentials import redact_text

ACTIVE_STATUSES = frozenset({"STAGED", "PROVISIONING", "RUNNING", "RETRIEVING"})
TERMINAL_STATUSES = frozenset({"COMPLETED", "FAILED", "TIMED_OUT"})


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


@dataclass
class JobRecord:
    job_id: str
    board_path: str
    gpu: str
    high_mem: bool
    transfer_mode: str
    status: str = "STAGED"
    runtime_name: str | None = None
    runtime_url: str | None = None
    input_sha256: str | None = None
    output_sha256: str | None = None
    output_path: str | None = None
    staging_dir: str | None = None
    remote_job_folder: str | None = None
    error: str | None = None
    created_at: str = field(default_factory=utc_now_iso)
    updated_at: str = field(default_factory=utc_now_iso)
    finished_at: str | None = None
    metrics: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> JobRecord:
        return cls(**data)


class JobStore:
    """Atomic JSON persistence for Colab render jobs on /data."""

    def __init__(self, jobs_dir: Path) -> None:
        self.jobs_dir = jobs_dir
        self.jobs_dir.mkdir(parents=True, exist_ok=True)

    def path_for(self, job_id: str) -> Path:
        return self.jobs_dir / f"{job_id}.json"

    def save(self, record: JobRecord) -> JobRecord:
        record.updated_at = utc_now_iso()
        if record.error:
            record.error = redact_text(record.error)
        target = self.path_for(record.job_id)
        tmp = self.jobs_dir / f".{record.job_id}.{os.getpid()}.tmp"
        tmp.write_text(json.dumps(record.to_dict(), indent=2), encoding="utf-8")
        os.replace(tmp, target)
        return record

    def load(self, job_id: str) -> JobRecord | None:
        target = self.path_for(job_id)
        if not target.is_file():
            return None
        data = json.loads(target.read_text(encoding="utf-8"))
        return JobRecord.from_dict(data)

    def list_jobs(self) -> list[JobRecord]:
        records: list[JobRecord] = []
        for path in sorted(self.jobs_dir.glob("*.json")):
            if path.name.startswith("."):
                continue
            try:
                records.append(JobRecord.from_dict(json.loads(path.read_text(encoding="utf-8"))))
            except Exception:
                continue
        records.sort(key=lambda r: r.created_at, reverse=True)
        return records

    def list_recoverable(self) -> list[JobRecord]:
        return [
            r
            for r in self.list_jobs()
            if r.status in ACTIVE_STATUSES or (r.status in TERMINAL_STATUSES and r.runtime_name is not None and not r.metrics.get("runtime_cleaned"))
        ]
