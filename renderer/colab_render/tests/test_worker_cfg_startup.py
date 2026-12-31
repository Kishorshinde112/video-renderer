import pytest
from colab_render.remote_worker import build_remote_worker_script

@pytest.mark.parametrize("flag", [True, False])
def test_worker_config_startup(flag):
    folder = "ship's \"deck\"\\path\n海"
    src = build_remote_worker_script("startup", "jupyter", 125, 600,
        auto_unassign=flag, drive_root_folder=folder)
    prefix, marker, _ = src.partition("JUPYTER_CWD =")
    assert marker
    ns = {}
    exec(prefix, ns)
    assert ns["JOB_ID"] == "startup"
    assert ns["JOB_CFG"]["auto_unassign"] is flag
    assert ns["JOB_CFG"]["drive_root_folder"] == folder
