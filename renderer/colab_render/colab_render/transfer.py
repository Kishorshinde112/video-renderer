"""Verified file transfer backends (Google Drive API v3 primary + Jupyter fallback)."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Protocol

import requests

from colab_render.credentials import ADCTokenManager, redact_text
from colab_render.jupyter_client import ColabJupyterClient
from colab_render.packager import compute_md5, compute_sha256, verify_sha256


class TransferError(RuntimeError):
    """Raised when upload, download, or checksum verification fails."""


class TransferBackend(Protocol):
    mode: str

    def stage_inputs(self, job_id: str, archive_path: Path, sha256_path: Path) -> str:
        ...

    def retrieve_outputs(
        self,
        job_id: str,
        output_dir: Path,
        expected_files: tuple[str, ...] = ("master.mp4", "output.sha256", "probe.json", "captions.srt", "status.json", "storyboard.jpg", "plate_3d.mp4", "segments_cache.tar"),
    ) -> dict[str, Any]:
        ...

    def probe_remote_outputs(self, job_id: str) -> dict[str, Any] | None:
        ...


class GoogleDriveTransfer:
    """Resumable Google Drive API v3 client with MD5 & SHA-256 verification."""

    mode = "drive"
    DRIVE_API = "https://www.googleapis.com/drive/v3/files"
    UPLOAD_API = "https://www.googleapis.com/upload/drive/v3/files"

    def __init__(
        self,
        token_manager: ADCTokenManager,
        root_folder_name: str = "ColabVideoStudioV4",
        session: requests.Session | None = None,
    ) -> None:
        self.token_manager = token_manager
        self.root_folder_name = root_folder_name
        self.session = session or requests.Session()

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token_manager.get_access_token()}"}

    def _find_child(self, name: str, parent_id: str | None = None, is_folder: bool | None = None) -> dict[str, Any] | None:
        escaped = name.replace("'", "\\'")
        clauses = [f"name = '{escaped}'", "trashed = false"]
        if parent_id:
            clauses.append(f"'{parent_id}' in parents")
        if is_folder is True:
            clauses.append("mimeType = 'application/vnd.google-apps.folder'")
        elif is_folder is False:
            clauses.append("mimeType != 'application/vnd.google-apps.folder'")
        q = " and ".join(clauses)
        resp = self.session.get(
            self.DRIVE_API,
            headers=self._headers(),
            params={
                "q": q,
                "fields": "files(id,name,size,md5Checksum,modifiedTime)",
                "pageSize": 10,
            },
            timeout=30,
        )
        if resp.status_code >= 400:
            raise TransferError(f"Drive list failed HTTP {resp.status_code}: {redact_text(resp.text[:300])}")
        files = resp.json().get("files", [])
        return files[0] if files else None

    def ensure_folder(self, name: str, parent_id: str | None = None) -> str:
        existing = self._find_child(name, parent_id=parent_id, is_folder=True)
        if existing:
            return str(existing["id"])
        meta: dict[str, Any] = {
            "name": name,
            "mimeType": "application/vnd.google-apps.folder",
        }
        if parent_id:
            meta["parents"] = [parent_id]
        resp = self.session.post(
            self.DRIVE_API,
            headers={**self._headers(), "Content-Type": "application/json"},
            params={"fields": "id,name"},
            json=meta,
            timeout=30,
        )
        if resp.status_code >= 400:
            raise TransferError(f"Drive folder create failed HTTP {resp.status_code}: {redact_text(resp.text[:300])}")
        return str(resp.json()["id"])

    def ensure_job_folders(self, job_id: str) -> tuple[str, str]:
        root_id = self.ensure_folder(self.root_folder_name)
        job_id_folder = self.ensure_folder(job_id, parent_id=root_id)
        in_id = self.ensure_folder("in", parent_id=job_id_folder)
        out_id = self.ensure_folder("out", parent_id=job_id_folder)
        return in_id, out_id

    def upload_file(self, local_path: Path, folder_id: str, remote_name: str | None = None) -> dict[str, Any]:
        name = remote_name or local_path.name
        size = local_path.stat().st_size
        local_md5 = compute_md5(local_path)

        existing = self._find_child(name, parent_id=folder_id, is_folder=False)
        if existing:
            init_method = "PATCH"
            init_url = f"{self.UPLOAD_API}/{existing['id']}"
            meta: dict[str, Any] = {"name": name}
        else:
            init_method = "POST"
            init_url = self.UPLOAD_API
            meta = {"name": name, "parents": [folder_id]}

        init_resp = self.session.request(
            init_method,
            init_url,
            headers={
                **self._headers(),
                "Content-Type": "application/json; charset=UTF-8",
                "X-Upload-Content-Length": str(size),
            },
            params={"uploadType": "resumable", "fields": "id,name,size,md5Checksum"},
            json=meta,
            timeout=30,
        )
        if init_resp.status_code >= 400 or "Location" not in init_resp.headers:
            raise TransferError(
                f"Drive resumable init failed HTTP {init_resp.status_code}: {redact_text(init_resp.text[:300])}"
            )
        upload_uri = init_resp.headers["Location"]

        chunk_size = 8 * 1024 * 1024
        uploaded = None
        if size == 0:
            r = self.session.put(
                upload_uri,
                headers={"Content-Length": "0", "Content-Range": "bytes */0"},
                timeout=60,
            )
            if r.status_code not in (200, 201):
                raise TransferError(f"Drive empty upload failed HTTP {r.status_code}")
            uploaded = r.json()
        else:
            with local_path.open("rb") as f:
                offset = 0
                while offset < size:
                    chunk = f.read(chunk_size)
                    end = offset + len(chunk) - 1
                    for attempt in range(3):
                        r = self.session.put(
                            upload_uri,
                            headers={
                                "Content-Length": str(len(chunk)),
                                "Content-Range": f"bytes {offset}-{end}/{size}",
                            },
                            data=chunk,
                            timeout=120,
                        )
                        if r.status_code in (200, 201):
                            uploaded = r.json()
                            break
                        if r.status_code == 308:
                            break
                        if r.status_code in (429, 500, 502, 503, 504) and attempt < 2:
                            time.sleep(2**attempt)
                            continue
                        raise TransferError(
                            f"Drive chunk upload failed HTTP {r.status_code}: {redact_text(r.text[:300])}"
                        )
                    offset += len(chunk)

        if not uploaded or uploaded.get("md5Checksum") != local_md5 or int(uploaded.get("size", -1)) != size:
            raise TransferError(
                f"Drive upload verification failed for {name}: expected md5={local_md5} size={size}, got {uploaded}"
            )
        return uploaded

    def download_file(self, file_meta: dict[str, Any], dest_path: Path) -> Path:
        file_id = str(file_meta["id"])
        expected_md5 = file_meta.get("md5Checksum")
        expected_size = int(file_meta["size"]) if "size" in file_meta else None
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest_path.with_suffix(dest_path.suffix + ".part")
        with self.session.get(
            f"{self.DRIVE_API}/{file_id}",
            headers=self._headers(),
            params={"alt": "media"},
            stream=True,
            timeout=120,
        ) as resp:
            if resp.status_code >= 400:
                raise TransferError(
                    f"Drive download failed HTTP {resp.status_code}: {redact_text(resp.text[:300])}"
                )
            with tmp.open("wb") as f:
                for chunk in resp.iter_content(chunk_size=1024 * 1024):
                    if chunk:
                        f.write(chunk)
        if expected_size is not None and tmp.stat().st_size != expected_size:
            tmp.unlink(missing_ok=True)
            raise TransferError(
                f"Downloaded size mismatch for {dest_path.name}: expected {expected_size}, got {tmp.stat().st_size}"
            )
        if expected_md5 and compute_md5(tmp) != expected_md5:
            tmp.unlink(missing_ok=True)
            raise TransferError(f"Downloaded MD5 mismatch for {dest_path.name}")
        tmp.replace(dest_path)
        return dest_path

    def stage_inputs(self, job_id: str, archive_path: Path, sha256_path: Path) -> str:
        in_id, _ = self.ensure_job_folders(job_id)
        self.upload_file(archive_path, in_id, "inputs.tar.gz")
        self.upload_file(sha256_path, in_id, "inputs.sha256")
        return f"{self.root_folder_name}/{job_id}"

    def probe_remote_outputs(self, job_id: str) -> dict[str, Any] | None:
        root = self._find_child(self.root_folder_name, is_folder=True)
        if not root:
            return None
        job_folder = self._find_child(job_id, parent_id=root["id"], is_folder=True)
        if not job_folder:
            return None
        out_folder = self._find_child("out", parent_id=job_folder["id"], is_folder=True)
        if not out_folder:
            return None
        resp = self.session.get(
            self.DRIVE_API,
            headers=self._headers(),
            params={
                "q": f"'{out_folder['id']}' in parents and trashed = false",
                "fields": "files(id,name,size,md5Checksum,modifiedTime)",
                "pageSize": 50,
            },
            timeout=30,
        )
        if resp.status_code >= 400:
            raise TransferError(f"Drive out list failed HTTP {resp.status_code}")
        files = {f["name"]: f for f in resp.json().get("files", [])}
        if "master.mp4" not in files or "output.sha256" not in files:
            return None
        return {"out_folder_id": out_folder["id"], "files": files}

    def retrieve_outputs(
        self,
        job_id: str,
        output_dir: Path,
        expected_files: tuple[str, ...] = ("master.mp4", "output.sha256", "probe.json", "captions.srt", "status.json", "storyboard.jpg", "plate_3d.mp4", "segments_cache.tar"),
    ) -> dict[str, Any]:
        found = self.probe_remote_outputs(job_id)
        if not found:
            raise TransferError(f"Drive outputs not ready for job {job_id} (missing master.mp4 or output.sha256)")
        files_map = found["files"]
        output_dir.mkdir(parents=True, exist_ok=True)
        downloaded: dict[str, str] = {}
        for name in expected_files:
            if name in files_map:
                dest = output_dir / name
                self.download_file(files_map[name], dest)
                downloaded[name] = str(dest)

        sha_file = output_dir / "output.sha256"
        master_file = output_dir / "master.mp4"
        expected_sha = sha_file.read_text(encoding="utf-8").strip().split()[0]
        verify_sha256(master_file, expected_sha)
        return {
            "files": downloaded,
            "master_mp4": str(master_file),
            "output_sha256": compute_sha256(master_file),
        }


class JupyterTransfer:
    """Fallback direct transfer via Jupyter /api/contents when Drive scope is unavailable."""

    mode = "jupyter"

    def __init__(self, jupyter_client: ColabJupyterClient | None = None) -> None:
        self.jupyter_client = jupyter_client
        self._staged: dict[str, tuple[Path, Path]] = {}

    def bind_client(self, jupyter_client: ColabJupyterClient) -> None:
        self.jupyter_client = jupyter_client

    def stage_inputs(self, job_id: str, archive_path: Path, sha256_path: Path) -> str:
        self._staged[job_id] = (archive_path, sha256_path)
        if self.jupyter_client is not None:
            self.jupyter_client.upload_file(archive_path, f"v4_job_{job_id}/inputs.tar.gz")
            self.jupyter_client.upload_file(sha256_path, f"v4_job_{job_id}/inputs.sha256")
        return f"v4_job_{job_id}"

    def push_staged_to_runtime(self, job_id: str) -> None:
        if self.jupyter_client is None:
            raise TransferError("Jupyter client not bound for jupyter transfer mode")
        archive_path, sha256_path = self._staged[job_id]
        self.jupyter_client.upload_file(archive_path, f"v4_job_{job_id}/inputs.tar.gz")
        self.jupyter_client.upload_file(sha256_path, f"v4_job_{job_id}/inputs.sha256")

    def probe_remote_outputs(self, job_id: str) -> dict[str, Any] | None:
        return None

    def retrieve_outputs(
        self,
        job_id: str,
        output_dir: Path,
        expected_files: tuple[str, ...] = ("master.mp4", "output.sha256", "probe.json", "captions.srt", "status.json", "storyboard.jpg", "plate_3d.mp4", "segments_cache.tar"),
    ) -> dict[str, Any]:
        if self.jupyter_client is None:
            raise TransferError("Jupyter client not bound for jupyter transfer mode")
        output_dir.mkdir(parents=True, exist_ok=True)
        downloaded: dict[str, str] = {}
        for name in expected_files:
            dest = output_dir / name
            try:
                self.jupyter_client.download_file(f"v4_job_{job_id}/out/{name}", dest)
                downloaded[name] = str(dest)
            except Exception:
                if name in ("master.mp4", "output.sha256"):
                    raise
        expected_sha = (output_dir / "output.sha256").read_text(encoding="utf-8").strip().split()[0]
        verify_sha256(output_dir / "master.mp4", expected_sha)
        return {
            "files": downloaded,
            "master_mp4": str(output_dir / "master.mp4"),
            "output_sha256": compute_sha256(output_dir / "master.mp4"),
        }
