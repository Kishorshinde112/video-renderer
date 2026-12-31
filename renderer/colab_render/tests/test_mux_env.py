import sys, subprocess, textwrap
from colab_render.remote_worker import build_remote_worker_script

def test_finish_env(tmp_path):
    src = build_remote_worker_script("mux","jupyter",125,600)
    part = src.split("tf.extractall(WORK_DIR)\n",1)[1].split("\negl_source =",1)[0]
    exec(textwrap.dedent(part), dict(WORK_DIR=tmp_path, sys=sys))
    result = subprocess.check_output(["bash","-eu","-c", """source env.sh
python -c 'import sys; print(sys.executable)' 
"""], cwd=tmp_path, text=True)
    assert result.strip() == sys.executable
    assert "/data/video-studio/v4/" not in (tmp_path/"env.sh").read_text()
