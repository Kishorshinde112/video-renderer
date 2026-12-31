"""Standalone NVIDIA EGL selection for Colab. Probe in fresh processes."""
import json
import os
from pathlib import Path
import subprocess
import sys

PROBE = """
import json, moderngl, sys
ctx = moderngl.create_standalone_context(backend="egl", device_index=int(sys.argv[1]), require=330)
print(json.dumps({k:ctx.info[k] for k in ('GL_VENDOR','GL_RENDERER','GL_VERSION')}))
ctx.release()
"""

def hardware(info):
    vendor = info.get("GL_VENDOR", "").lower()
    renderer = info.get("GL_RENDERER", "").lower()
    return "nvidia" in vendor and bool(renderer) and not any(
        m in vendor + renderer for m in ("mesa", "llvmpipe", "softpipe", "swrast", "swiftshader", "gdi generic", "software"))

def select(folder, log, driver=None):
    import ctypes.util
    key = "__EGL_VENDOR_LIBRARY_FILENAMES"
    vendors = sorted(Path("/usr/share/glvnd/egl_vendor.d").glob("*nvidia*.json"))
    lib = ctypes.util.find_library("EGL_nvidia")
    if not vendors and lib:
        manifest = folder / "nvidia_egl.json"
        manifest.write_text(json.dumps({"file_format_version":"1.0.0","ICD":{"library_path":lib}}))
        vendors = [manifest]
    log("EGL_INIT", f"NVIDIA EGL library={lib}, manifests={len(vendors)}")
    private = None
    if not lib and not vendors and driver:
        log("EGL_INIT", "Device nodes: " + str([p.name for p in Path("/dev").glob("nvidia*")] + [p.name for p in Path("/dev/dri").glob("*")]))
        manifest, private = stage(folder, driver, log)
        vendors = [manifest]
    for manifest in (vendors if private else [*vendors, None]):
        env = dict(os.environ)
        if manifest:
            env[key] = str(manifest)
        if private:
            env["LD_LIBRARY_PATH"] = private + (":" + env["LD_LIBRARY_PATH"] if env.get("LD_LIBRARY_PATH") else "")
        for index in range(4):
            try:
                p = subprocess.run([sys.executable, "-c", PROBE, str(index)],
                    env=env, capture_output=True, text=True, timeout=5)
                if p.returncode:
                    log("EGL_INIT", f"device {index}: probe exit {p.returncode} {p.stderr.strip()[-180:]}")
                    continue
                info = json.loads(p.stdout.strip().splitlines()[-1])
                if hardware(info):
                    return info, index, env.get(key)
                log("EGL_INIT", f"device {index}: rejected {info.get('GL_RENDERER')}")
            except (ValueError, IndexError, subprocess.TimeoutExpired):
                log("EGL_INIT", f"device {index}: invalid or timed-out probe")
    raise RuntimeError("No hardware NVIDIA EGL context. Check NVIDIA graphics libraries and driver exposure.")

def install_hook(gl, index, expected):
    original = gl.create_standalone_context
    def checked(*args, **kwargs):
        kwargs.update(backend="egl", device_index=index)
        ctx = original(*args, **kwargs)
        if not hardware(ctx.info) or ctx.info["GL_RENDERER"] != expected:
            ctx.release()
            raise RuntimeError("Render process EGL differs from verified NVIDIA device")
        return ctx
    gl.create_standalone_context = checked

# SHA256 from NVIDIA's Ubuntu CUDA repository Packages.gz.
HASHES = {
    "2204": "40fd64615a71120d3373c63f03b93766c11da9e4249a8fd7760c3506b4230b95",
    "2404": "57357a4fe940462aa14866a282d5085976f313637fd240baca8b99956b9cd627",
}

def stage(root, driver, log):
    import hashlib, platform, urllib.request
    distro = platform.freedesktop_os_release()
    version = distro.get("VERSION_ID","").replace(".","")
    if (driver != "580.82.07" or distro.get("ID") != "ubuntu"
            or version not in HASHES or platform.machine() != "x86_64"):
        raise RuntimeError(f"No verified NVIDIA EGL package for {driver}, {distro.get('ID')} {version}")
    filename = "libnvidia-gl-580_580.82.07-0ubuntu1_amd64.deb"
    url = f"https://developer.download.nvidia.com/compute/cuda/repos/ubuntu{version}/x86_64/{filename}"
    log("EGL_INIT", f"Staging private NVIDIA EGL libraries for {driver}, Ubuntu {version}")
    digest = hashlib.sha256()
    package = root / filename
    with urllib.request.urlopen(url, timeout=25) as response, package.open("xb") as out:
        while chunk := response.read(1024*1024):
            if out.tell()+len(chunk) > 180_000_000:
                raise RuntimeError("Unexpected NVIDIA package size")
            digest.update(chunk)
            out.write(chunk)
    if digest.hexdigest() != HASHES[version]:
        raise RuntimeError("NVIDIA graphics package SHA256 mismatch")
    subprocess.run(["dpkg-deb","-x",str(package),str(root)],check=True,timeout=40)
    package.unlink()
    libdir = root / "usr/lib/x86_64-linux-gnu"
    lib = libdir / ("libEGL_nvidia.so." + driver)
    if not lib.is_file():
        raise RuntimeError("Missing versioned NVIDIA EGL binary")
    manifest = root / "egl-private.json"
    manifest.write_text(json.dumps({"file_format_version":"1.0.0","ICD":{"library_path":str(lib)}}))
    return manifest, str(libdir)
