import json
from types import SimpleNamespace
from unittest.mock import Mock
import pytest
from colab_render import egl_select as e
from colab_render.remote_worker import build_remote_worker_script

gpu = dict(GL_VENDOR="NVIDIA Corporation", GL_RENDERER="Tesla T4")
cpu = dict(GL_VENDOR="Mesa", GL_RENDERER="llvmpipe")

def test_skip_mesa(tmp_path, monkeypatch):
    import ctypes.util
    monkeypatch.setattr(ctypes.util, "find_library", lambda name: "libEGL_nvidia.so.0")
    def probe(cmd, **kw):
        return SimpleNamespace(returncode=0, stdout=json.dumps(cpu if cmd[-1]=="0" else gpu))
    monkeypatch.setattr(e.subprocess, "run", probe)
    info, index, manifest = e.select(tmp_path, Mock())
    assert index == 1 and info == gpu and manifest

def test_all_software(tmp_path, monkeypatch):
    import ctypes.util
    monkeypatch.setattr(ctypes.util, "find_library", lambda name: None)
    monkeypatch.setattr(e.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout=json.dumps(cpu))))
    with pytest.raises(RuntimeError, match="No hardware"):
        e.select(tmp_path, Mock())

def test_generated_child(tmp_path):
    src = build_remote_worker_script("smoke","jupyter",125,600)
    ns = dict(BOOTSTRAP_PATH=tmp_path/"child.py", egl_choice=(gpu,1,None))
    exec(src[src.index("egl_source ="):src.index("def run_v4_pipeline")], ns)
    ns["write_egl_bootstrap"]()
    child = ns["BOOTSTRAP_PATH"].read_text()
    compile(child,"child","exec")
    assert "install_hook(moderngl, 1, 'Tesla T4')" in child
    ctx = Mock(info=gpu)
    original = Mock(return_value=ctx)
    gl = SimpleNamespace(create_standalone_context=original)
    ns["egl_helpers"]["install_hook"](gl,1,"Tesla T4")
    assert gl.create_standalone_context() == ctx
    original.assert_called_once_with(backend="egl",device_index=1)
    ctx.info = cpu
    with pytest.raises(RuntimeError):
        gl.create_standalone_context()
    ctx.release.assert_called_once()

def test_bad_hash(tmp_path, monkeypatch):
    import io, platform, urllib.request
    monkeypatch.setattr(platform,"freedesktop_os_release",lambda:dict(ID="ubuntu",VERSION_ID="22.04"))
    monkeypatch.setattr(urllib.request,"urlopen",lambda *a,**k: io.BytesIO(b"bad"))
    with pytest.raises(RuntimeError,match="SHA256"):
        e.stage(tmp_path,"580.82.07",Mock())
    with pytest.raises(RuntimeError,match="No verified"):
        e.stage(tmp_path,"580.99.99",Mock())

def test_private_env(tmp_path,monkeypatch):
    import ctypes.util
    monkeypatch.setattr(ctypes.util,"find_library",lambda name:None)
    monkeypatch.setattr(e.Path,"glob",lambda *args:iter([]))
    monkeypatch.setattr(e,"stage",lambda *a:(tmp_path/"egl-private.json","/private"))
    def probe(cmd,**kwargs):
        env=kwargs["env"]
        assert env["LD_LIBRARY_PATH"].split(":")[0]=="/private"
        assert env["__EGL_VENDOR_LIBRARY_FILENAMES"]==str(tmp_path/"egl-private.json")
        return SimpleNamespace(returncode=0,stdout=json.dumps(gpu))
    monkeypatch.setattr(e.subprocess,"run",probe)
    assert e.select(tmp_path,Mock(),"580.82.07")[0]==gpu
