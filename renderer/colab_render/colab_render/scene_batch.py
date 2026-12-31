"""Colab-only scene3d entrypoint, launched through the verified EGL hook."""
import json
import sys
from pathlib import Path
import shutil
sys.path.insert(0, str(Path("e3d").resolve()))
import gl
import scene

def main():
    gl.FF = shutil.which("ffmpeg")
    board = json.loads(Path("board.json").read_text())
    output = Path("render")
    output.mkdir(exist_ok=True)
    tracks = []
    with (output / "list.txt").open("w") as playlist:
        for i, shot in enumerate(board["shots"]):
            spec = shot["dynamic"]
            f = output / f"{i}.json"
            track = output / f"{i}.track.json"
            f.write_text(json.dumps(spec))
            print(f"Colab scene3d {i+1}/{len(board['shots'])}", flush=True)
            scene.main(str(f), str(output / f"{i}.mp4"), str(track))
            data = json.loads(track.read_text())
            if data["frames"] != round(shot["seconds"]*25):
                raise ValueError("scene3d frame count mismatch")
            tracks.append(data)
            playlist.write(f"file '{i}.mp4'\n")
    (output / "tracks.json").write_text(json.dumps(tracks, allow_nan=False))

if __name__ == "__main__":
    main()
