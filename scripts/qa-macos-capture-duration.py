"""Verify that a static video frame and AAC track reach the recorded stop time."""
import json
import os
from pathlib import Path
import subprocess

movie, = Path("capture").glob("*.mp4")
probe = Path(os.environ["INSTALLED_APP"]).parents[1] / "Resources/ffprobe/ffprobe"
info = json.loads(subprocess.check_output([probe, "-v", "error", "-show_streams", "-of", "json", movie]))
streams = {s["codec_type"]: s for s in info["streams"]}

def interval(stream):
    start = float(stream["start_time"])
    return start, start + float(stream["duration"])

v_start, v_end = interval(streams["video"])
a_start, a_end = interval(streams["audio"])
print(f"Video {v_start:.3f} to {v_end:.3f}s, audio {a_start:.3f} to {a_end:.3f}s")
assert 14 <= v_end - v_start <= 20
assert 14 <= a_end - a_start <= 20
assert abs(v_end - a_end) < 0.3
