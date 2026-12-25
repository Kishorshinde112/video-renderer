"""SQLite WAL job ledger, versioning, duplicate-job prevention, pause/resume, and final approval gates."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from editor.models import DirectorBrief, EditorJobSummary


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS editor_jobs (
  job_id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  director_client TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0.0,
  brief_json TEXT NOT NULL,
  project_id TEXT,
  current_revision TEXT,
  preview_status TEXT,
  preview_job_id TEXT,
  final_job_id TEXT,
  assets_used_json TEXT NOT NULL DEFAULT '[]',
  visual_inspections_json TEXT NOT NULL DEFAULT '[]',
  pending_issues_json TEXT NOT NULL DEFAULT '[]',
  unaffected_scenes_preserved INTEGER,
  backend_status_json TEXT,
  retry_after_seconds INTEGER,
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  error_json TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS job_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  rev_index INTEGER NOT NULL,
  v5_revision TEXT,
  trigger TEXT NOT NULL,
  changed_scene_ids_json TEXT NOT NULL DEFAULT '[]',
  unaffected_scenes_verified INTEGER,
  visual_pass_count INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at REAL NOT NULL,
  FOREIGN KEY (job_id) REFERENCES editor_jobs(job_id)
);

CREATE TABLE IF NOT EXISTS final_approvals (
  approval_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  expected_revision TEXT NOT NULL,
  notes TEXT,
  consumed_job_id TEXT,
  approved_at REAL NOT NULL,
  FOREIGN KEY (job_id) REFERENCES editor_jobs(job_id)
);

CREATE TABLE IF NOT EXISTS gpu_mode_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_mode TEXT NOT NULL,
  context_length INTEGER NOT NULL,
  explicit_user_approval INTEGER NOT NULL,
  confirm_stop_other_model INTEGER NOT NULL,
  dry_run INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT,
  requested_by TEXT,
  created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS gpu_lifecycle_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  runtime_name TEXT,
  accelerator TEXT,
  started_at REAL,
  stopped_at REAL,
  stopped_by_owner INTEGER NOT NULL DEFAULT 0,
  last_state TEXT,
  last_error TEXT,
  last_vram_json TEXT,
  context_length INTEGER,
  updated_at REAL NOT NULL
);
"""


def compute_brief_hash(brief: DirectorBrief) -> str:
    payload = brief.model_dump(exclude={"idempotency_key"}, mode="json")
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


class JobStore:
    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL;")
            self._conn.execute("PRAGMA foreign_keys=ON;")
            self._conn.executescript(SCHEMA_SQL)
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def _row_to_summary(self, row: sqlite3.Row, *, duplicate_reused: bool = False) -> EditorJobSummary:
        usp = row["unaffected_scenes_preserved"]
        return EditorJobSummary(
            job_id=row["job_id"],
            director_client=row["director_client"],
            status=row["status"],
            stage=row["stage"],
            progress=float(row["progress"] or 0.0),
            project_id=row["project_id"],
            revision=row["current_revision"],
            preview_status=row["preview_status"],
            preview_job_id=row["preview_job_id"],
            final_job_id=row["final_job_id"],
            assets_used=json.loads(row["assets_used_json"] or "[]"),
            visual_inspections=json.loads(row["visual_inspections_json"] or "[]"),
            pending_issues=json.loads(row["pending_issues_json"] or "[]"),
            unaffected_scenes_preserved=(None if usp is None else bool(usp)),
            backend_status=(json.loads(row["backend_status_json"]) if row["backend_status_json"] else None),
            retry_after_seconds=row["retry_after_seconds"],
            metrics=json.loads(row["metrics_json"] or "{}"),
            error=(json.loads(row["error_json"]) if row["error_json"] else None),
            duplicate_reused=duplicate_reused,
            created_at=float(row["created_at"]),
            updated_at=float(row["updated_at"]),
        )

    def create_job(self, brief: DirectorBrief) -> tuple[EditorJobSummary, bool]:
        """Create a new job or return an existing job on matching idempotency_key."""
        idem_key = brief.idempotency_key or f"auto:{compute_brief_hash(brief)}"
        now = time.time()
        with self._lock:
            existing = self._conn.execute(
                "SELECT * FROM editor_jobs WHERE idempotency_key = ?", (idem_key,)
            ).fetchone()
            if existing is not None:
                return self._row_to_summary(existing, duplicate_reused=True), True

            job_id = f"edj_{uuid.uuid4().hex[:14]}"
            self._conn.execute(
                """
                INSERT INTO editor_jobs (
                  job_id, idempotency_key, director_client, status, stage, progress,
                  brief_json, project_id, assets_used_json, created_at, updated_at
                ) VALUES (?, ?, ?, 'queued', 'queued', 0.0, ?, ?, ?, ?, ?)
                """,
                (
                    job_id,
                    idem_key,
                    brief.director_client,
                    brief.model_dump_json(),
                    brief.existing_project_id,
                    json.dumps([a.filename for a in brief.source_assets]),
                    now,
                    now,
                ),
            )
            self._conn.commit()
            row = self._conn.execute("SELECT * FROM editor_jobs WHERE job_id = ?", (job_id,)).fetchone()
            return self._row_to_summary(row), False

    def get_job(self, job_id: str) -> EditorJobSummary | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM editor_jobs WHERE job_id = ?", (job_id,)).fetchone()
            return self._row_to_summary(row) if row else None

    def get_job_raw(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM editor_jobs WHERE job_id = ?", (job_id,)).fetchone()
            if not row:
                return None
            return {
                "summary": self._row_to_summary(row),
                "brief": DirectorBrief.model_validate_json(row["brief_json"]),
                "checkpoint": json.loads(row["checkpoint_json"] or "{}"),
                "cancel_requested": bool(row["cancel_requested"]),
            }

    def list_jobs(self, *, limit: int = 50, statuses: list[str] | None = None) -> list[EditorJobSummary]:
        with self._lock:
            if statuses:
                placeholders = ",".join("?" for _ in statuses)
                rows = self._conn.execute(
                    f"SELECT * FROM editor_jobs WHERE status IN ({placeholders}) ORDER BY updated_at DESC LIMIT ?",
                    (*statuses, limit),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM editor_jobs ORDER BY updated_at DESC LIMIT ?", (limit,)
                ).fetchall()
            return [self._row_to_summary(r) for r in rows]

    def count_active_jobs(self) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS cnt FROM editor_jobs WHERE status IN ('queued', 'running', 'revising')"
            ).fetchone()
            return int(row["cnt"] if row else 0)

    def update_job(
        self,
        job_id: str,
        *,
        status: str | None = None,
        stage: str | None = None,
        progress: float | None = None,
        project_id: str | None = None,
        revision: str | None = None,
        preview_status: str | None = None,
        preview_job_id: str | None = None,
        final_job_id: str | None = None,
        assets_used: list[str] | None = None,
        visual_inspections: list[dict[str, Any]] | None = None,
        pending_issues: list[dict[str, Any]] | None = None,
        unaffected_scenes_preserved: bool | None = None,
        backend_status: dict[str, Any] | None = None,
        retry_after_seconds: int | None = None,
        clear_retry_after: bool = False,
        checkpoint: dict[str, Any] | None = None,
        metrics: dict[str, Any] | None = None,
        error: dict[str, Any] | None = None,
        clear_error: bool = False,
    ) -> EditorJobSummary:
        sets: list[str] = ["updated_at = ?"]
        vals: list[Any] = [time.time()]

        def _add(col: str, val: Any) -> None:
            sets.append(f"{col} = ?")
            vals.append(val)

        if status is not None:
            _add("status", status)
        if stage is not None:
            _add("stage", stage)
        if progress is not None:
            _add("progress", max(0.0, min(1.0, float(progress))))
        if project_id is not None:
            _add("project_id", project_id)
        if revision is not None:
            _add("current_revision", revision)
        if preview_status is not None:
            _add("preview_status", preview_status)
        if preview_job_id is not None:
            _add("preview_job_id", preview_job_id)
        if final_job_id is not None:
            _add("final_job_id", final_job_id)
        if assets_used is not None:
            _add("assets_used_json", json.dumps(assets_used))
        if visual_inspections is not None:
            _add("visual_inspections_json", json.dumps(visual_inspections))
        if pending_issues is not None:
            _add("pending_issues_json", json.dumps(pending_issues))
        if unaffected_scenes_preserved is not None:
            _add("unaffected_scenes_preserved", 1 if unaffected_scenes_preserved else 0)
        if backend_status is not None:
            _add("backend_status_json", json.dumps(backend_status))
        if clear_retry_after:
            _add("retry_after_seconds", None)
        elif retry_after_seconds is not None:
            _add("retry_after_seconds", int(retry_after_seconds))
        if checkpoint is not None:
            _add("checkpoint_json", json.dumps(checkpoint))
        if metrics is not None:
            _add("metrics_json", json.dumps(metrics))
        if clear_error:
            _add("error_json", None)
        elif error is not None:
            _add("error_json", json.dumps(error))

        vals.append(job_id)
        with self._lock:
            self._conn.execute(f"UPDATE editor_jobs SET {', '.join(sets)} WHERE job_id = ?", vals)
            self._conn.commit()
            row = self._conn.execute("SELECT * FROM editor_jobs WHERE job_id = ?", (job_id,)).fetchone()
            if not row:
                raise KeyError(f"Editor job '{job_id}' not found")
            return self._row_to_summary(row)

    def request_cancel(self, job_id: str) -> EditorJobSummary | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM editor_jobs WHERE job_id = ?", (job_id,)).fetchone()
            if not row:
                return None
            new_status = row["status"]
            if row["status"] in {"queued", "paused_backend_unavailable", "paused_gpu_offline", "running", "revising"}:
                new_status = "cancelled"
            self._conn.execute(
                "UPDATE editor_jobs SET cancel_requested = 1, status = ?, stage = 'cancelled', updated_at = ? WHERE job_id = ?",
                (new_status, time.time(), job_id),
            )
            self._conn.commit()
            updated = self._conn.execute("SELECT * FROM editor_jobs WHERE job_id = ?", (job_id,)).fetchone()
            return self._row_to_summary(updated)

    def get_gpu_lifecycle_state(self) -> dict[str, Any]:
        with self._lock:
            row = self._conn.execute("SELECT * FROM gpu_lifecycle_state WHERE id = 1").fetchone()
            if not row:
                return {
                    "runtime_name": None,
                    "accelerator": None,
                    "started_at": None,
                    "stopped_at": None,
                    "stopped_by_owner": False,
                    "last_state": "unknown",
                    "last_error": None,
                    "last_vram": None,
                    "context_length": None,
                    "updated_at": None,
                }
            return {
                "runtime_name": row["runtime_name"],
                "accelerator": row["accelerator"],
                "started_at": row["started_at"],
                "stopped_at": row["stopped_at"],
                "stopped_by_owner": bool(row["stopped_by_owner"]),
                "last_state": row["last_state"],
                "last_error": row["last_error"],
                "last_vram": json.loads(row["last_vram_json"]) if row["last_vram_json"] else None,
                "context_length": row["context_length"],
                "updated_at": row["updated_at"],
            }

    def save_gpu_lifecycle_state(
        self,
        *,
        runtime_name: str | None = None,
        accelerator: str | None = None,
        started_at: float | None = None,
        stopped_at: float | None = None,
        stopped_by_owner: bool | None = None,
        last_state: str | None = None,
        last_error: str | None = None,
        clear_error: bool = False,
        last_vram: dict[str, Any] | None = None,
        context_length: int | None = None,
    ) -> dict[str, Any]:
        cur = self.get_gpu_lifecycle_state()
        new_rt = cur["runtime_name"] if runtime_name is None else runtime_name
        new_acc = cur["accelerator"] if accelerator is None else accelerator
        new_start = cur["started_at"] if started_at is None else started_at
        new_stop = cur["stopped_at"] if stopped_at is None else stopped_at
        new_sbo = cur["stopped_by_owner"] if stopped_by_owner is None else stopped_by_owner
        new_state = cur["last_state"] if last_state is None else last_state
        new_err = None if clear_error else (cur["last_error"] if last_error is None else last_error)
        new_vram = cur["last_vram"] if last_vram is None else last_vram
        new_ctx = cur["context_length"] if context_length is None else context_length
        now = time.time()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO gpu_lifecycle_state (
                  id, runtime_name, accelerator, started_at, stopped_at, stopped_by_owner,
                  last_state, last_error, last_vram_json, context_length, updated_at
                ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  runtime_name = excluded.runtime_name,
                  accelerator = excluded.accelerator,
                  started_at = excluded.started_at,
                  stopped_at = excluded.stopped_at,
                  stopped_by_owner = excluded.stopped_by_owner,
                  last_state = excluded.last_state,
                  last_error = excluded.last_error,
                  last_vram_json = excluded.last_vram_json,
                  context_length = excluded.context_length,
                  updated_at = excluded.updated_at
                """,
                (
                    new_rt,
                    new_acc,
                    new_start,
                    new_stop,
                    1 if new_sbo else 0,
                    new_state,
                    new_err,
                    json.dumps(new_vram) if new_vram is not None else None,
                    new_ctx,
                    now,
                ),
            )
            self._conn.commit()
        return self.get_gpu_lifecycle_state()

    def cancel_all_active_jobs(self) -> list[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT job_id FROM editor_jobs WHERE status IN ('queued', 'running', 'revising')"
            ).fetchall()
            ids = [str(r["job_id"]) for r in rows]
            if ids:
                now = time.time()
                for jid in ids:
                    self._conn.execute(
                        "UPDATE editor_jobs SET cancel_requested = 1, status = 'cancelled', stage = 'cancelled_for_gpu_stop', updated_at = ? WHERE job_id = ?",
                        (now, jid),
                    )
                self._conn.commit()
            return ids

    def is_cancelled(self, job_id: str) -> bool:
        with self._lock:
            row = self._conn.execute("SELECT cancel_requested, status FROM editor_jobs WHERE job_id = ?", (job_id,)).fetchone()
            return bool(row and (row["cancel_requested"] or row["status"] == "cancelled"))

    def record_revision(
        self,
        job_id: str,
        *,
        v5_revision: str | None,
        trigger: str,
        changed_scene_ids: list[str] | None = None,
        unaffected_scenes_verified: bool | None = None,
        visual_pass_count: int = 0,
        notes: str = "",
    ) -> dict[str, Any]:
        with self._lock:
            cur = self._conn.execute(
                "SELECT COALESCE(MAX(rev_index), 0) AS mx FROM job_revisions WHERE job_id = ?", (job_id,)
            ).fetchone()
            next_idx = int(cur["mx"]) + 1
            now = time.time()
            self._conn.execute(
                """
                INSERT INTO job_revisions (
                  job_id, rev_index, v5_revision, trigger, changed_scene_ids_json,
                  unaffected_scenes_verified, visual_pass_count, notes, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    job_id,
                    next_idx,
                    v5_revision,
                    trigger,
                    json.dumps(changed_scene_ids or []),
                    None if unaffected_scenes_verified is None else (1 if unaffected_scenes_verified else 0),
                    visual_pass_count,
                    notes[:1000],
                    now,
                ),
            )
            self._conn.commit()
            return {
                "rev_index": next_idx,
                "v5_revision": v5_revision,
                "trigger": trigger,
                "changed_scene_ids": changed_scene_ids or [],
                "unaffected_scenes_verified": unaffected_scenes_verified,
                "visual_pass_count": visual_pass_count,
                "created_at": now,
            }

    def list_revisions(self, job_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM job_revisions WHERE job_id = ? ORDER BY rev_index ASC", (job_id,)
            ).fetchall()
            return [
                {
                    "rev_index": r["rev_index"],
                    "v5_revision": r["v5_revision"],
                    "trigger": r["trigger"],
                    "changed_scene_ids": json.loads(r["changed_scene_ids_json"] or "[]"),
                    "unaffected_scenes_verified": (
                        None if r["unaffected_scenes_verified"] is None else bool(r["unaffected_scenes_verified"])
                    ),
                    "visual_pass_count": r["visual_pass_count"],
                    "notes": r["notes"],
                    "created_at": r["created_at"],
                }
                for r in rows
            ]

    def record_final_approval(
        self,
        job_id: str,
        *,
        approved_by: str,
        expected_revision: str,
        notes: str = "",
    ) -> dict[str, Any]:
        approval_id = f"apr_{uuid.uuid4().hex[:14]}"
        now = time.time()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO final_approvals (approval_id, job_id, approved_by, expected_revision, notes, approved_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (approval_id, job_id, approved_by, expected_revision, notes[:1000], now),
            )
            self._conn.execute(
                "UPDATE editor_jobs SET status = 'final_approved', stage = 'final_approved', updated_at = ? WHERE job_id = ?",
                (now, job_id),
            )
            self._conn.commit()
        return {
            "approval_id": approval_id,
            "job_id": job_id,
            "approved_by": approved_by,
            "expected_revision": expected_revision,
            "approved_at": now,
        }

    def get_valid_final_approval(self, job_id: str, *, expected_revision: str | None = None) -> dict[str, Any] | None:
        with self._lock:
            if expected_revision:
                row = self._conn.execute(
                    """
                    SELECT * FROM final_approvals
                    WHERE job_id = ? AND expected_revision = ? AND consumed_job_id IS NULL
                    ORDER BY approved_at DESC LIMIT 1
                    """,
                    (job_id, expected_revision),
                ).fetchone()
            else:
                row = self._conn.execute(
                    """
                    SELECT * FROM final_approvals
                    WHERE job_id = ? AND consumed_job_id IS NULL
                    ORDER BY approved_at DESC LIMIT 1
                    """,
                    (job_id,),
                ).fetchone()
            if not row:
                return None
            return dict(row)

    def log_gpu_mode_audit(
        self,
        *,
        target_mode: str,
        context_length: int,
        explicit_user_approval: bool,
        confirm_stop_other_model: bool,
        dry_run: bool,
        outcome: str,
        detail: str,
        requested_by: str,
    ) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO gpu_mode_audit (
                  target_mode, context_length, explicit_user_approval, confirm_stop_other_model,
                  dry_run, outcome, detail, requested_by, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    target_mode,
                    int(context_length),
                    1 if explicit_user_approval else 0,
                    1 if confirm_stop_other_model else 0,
                    1 if dry_run else 0,
                    outcome,
                    detail[:500],
                    requested_by[:80],
                    time.time(),
                ),
            )
            self._conn.commit()
