# `packager.py` Version Control & Rollback Procedure

**Repository:** `/data/video-studio/colab_render` (branch `main`, initialized in Phase 10.1)  
**Tracked File:** `colab_render/packager.py`  
**Exclusions (`.gitignore`):** `.venv/`, `outputs/`, `.pytest_cache/`, `__pycache__/`, `*.pyc`, `boards/`, `*.pre_*`, `*.prelibs`, `*.premux`, `*.pre_egl`

---

## 1. Commits & Tags

| Tag | Commit | Description | `packager.py` SHA-256 |
|---|---|---|---|
| `baseline/pre-phase10` | `aca463e` | Exact pre-Phase-10 `colab_render` baseline (33 files, 6,054 lines) | `828ab2192c2acf0b7100038134952e18e2078e1f03c809a6da5ee8801b95c1e5` |
| `v5-phase10-portable-tts` | `27549ea` | Adds host-side `bundled_audio_files` packing into `library/` inside Colab tarballs (+14 lines) | `2e73f50694e281b555613ba2a10f660267d01087db4c11ecd3963b6bba73d57e` |

*(Historical backup reference: `packager.py.pre_v5_unified` SHA-256 `2131d604eff119c6c4b4f1d410eacf1abf07be877f4bd60b4f1b5969739fd218`.)*

---

## 2. Exact Diff (`baseline/pre-phase10..v5-phase10-portable-tts`)

```diff
diff --git a/colab_render/packager.py b/colab_render/packager.py
--- a/colab_render/packager.py
+++ b/colab_render/packager.py
@@ -231,6 +231,20 @@ def package_v4_job(
                 asrc = lib_dir / safe_name
                 if asrc.is_file():
                     files_to_pack["library/" + safe_name] = asrc
+        # Phase 10: Pack host-side pre-synthesized portable TTS / audio assets
+        raw_audio_bundle = board_for_colab.get("bundled_audio_files") or {}
+        if isinstance(raw_audio_bundle, dict) and raw_audio_bundle:
+            for arc_name, src_ref in raw_audio_bundle.items():
+                safe_name = Path(str(arc_name)).name
+                if not safe_name or ".." in str(arc_name):
+                    continue
+                sp = Path(str(src_ref))
+                if not sp.is_absolute():
+                    sp = (board_resolved.parent / sp).resolve()
+                if not sp.is_file():
+                    raise FileNotFoundError(f"Bundled portable audio file not found: {arc_name} -> {src_ref}")
+                files_to_pack["library/" + safe_name] = sp
+            board_for_colab["bundled_audio_files"] = {Path(str(k)).name: "library/" + Path(str(k)).name for k in raw_audio_bundle.keys()}
         raw_plates = board_for_colab.get("pre_rendered_plates") or {}
```

---

## 3. Rollback Procedure (Non-Destructive)

To revert `packager.py` to the exact pre-Phase-10 state:

```bash
cd /data/video-studio/colab_render
git checkout baseline/pre-phase10 -- colab_render/packager.py
sha256sum colab_render/packager.py
# Expected: 828ab2192c2acf0b7100038134952e18e2078e1f03c809a6da5ee8801b95c1e5
.venv/bin/pytest -q
# Expected: 58 passed
```

To restore the Phase 10 portable TTS version:

```bash
cd /data/video-studio/colab_render
git checkout v5-phase10-portable-tts -- colab_render/packager.py
.venv/bin/pytest -q
```

---

## 4. Verification
- `.venv/bin/pytest -q` at tag `v5-phase10-portable-tts` (`27549ea`): **`58 passed in 2.51s`**.
