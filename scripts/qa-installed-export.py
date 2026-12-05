"""Export a five-minute HD synchronization reference through the installed editor."""
import json
import sys
import os
from pathlib import Path
import re
import tempfile
import shutil
import subprocess
import time

root = Path("qa-output").resolve()
root.mkdir(exist_ok=True)
ffmpeg = str(next(p for p in Path("node_modules/ffmpeg-static").resolve().glob("ffmpeg*") if p.name in {"ffmpeg", "ffmpeg.exe"}))
work = Path(tempfile.mkdtemp(prefix="recordly-installed-qa-")).resolve()
source = Path(os.environ.get("QA_LIVE_REFERENCE", work / "reference.mp4")).resolve()
output = work / "output.mp4"
report = Path(str(output) + ".report.json")
preroll = int(os.environ.get("QA_REFERENCE_PREROLL_SECONDS", "0"))
duration = preroll + 300
markers = [preroll + t for t in (2, 150, 298)]
flash = "+".join(f"between(t,{t},{t + .25})" for t in markers)
beep = "+".join(f"between(t,{t},{t + .25})" for t in markers)
if os.environ.get("QA_LIVE_RECORDING"):
    source = Path(os.environ["QA_LIVE_RECORDING"]).resolve()
else:
    subprocess.run([ffmpeg, "-v", "error", "-y", "-f", "lavfi", "-i",
        f"color=0x444444:s=1920x1080:r=24,drawbox=color=white:t=fill:enable='{flash}'",
        "-f", "lavfi", "-i", f"aevalsrc='0.5*sin(2*PI*880*t)*({beep})':s=48000",
        "-t", str(duration), "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", str(source)], check=True)
    if "--generate-only" in sys.argv:
        sys.exit(0)
env = dict(os.environ, RECORDLY_SMOKE_EXPORT="1", RECORDLY_SMOKE_EXPORT_INPUT=str(source), RECORDLY_SMOKE_EXPORT_USE_NATIVE="1", ELECTRON_ENABLE_LOGGING="1",
           RECORDLY_SMOKE_EXPORT_OUTPUT=str(output), RECORDLY_SMOKE_EXPORT_QUALITY="source", RECORDLY_SMOKE_EXPORT_FPS="24")
with (root / "application.log").open("wb") as log:
    app = subprocess.Popen([env["INSTALLED_APP"], "--enable-logging=stderr", "--v=0"], env=env, stdout=log, stderr=subprocess.STDOUT)
    try:
        deadline = time.monotonic() + 2400
        next_log = 0
        while not report.exists():
            if time.monotonic() >= next_log:
                next_log = time.monotonic() + 60
                print((root / "application.log").read_text(errors="replace")[-2000:], flush=True)
            if app.poll() is not None:
                raise RuntimeError(f"Installed app exited: {app.returncode}")
            if time.monotonic() > deadline:
                raise TimeoutError("Export report missing after 40 minutes")
            time.sleep(2)
        result = json.loads(report.read_text(encoding="utf8"))
        shutil.copyfile(report, root / report.name)
        if not result.get("success"):
            raise RuntimeError(result)
    finally:
        if app.poll() is None:
            app.terminate()
            try:
                app.wait(timeout=15)
            except subprocess.TimeoutExpired:
                app.kill()
                app.wait()

shutil.copyfile(output, root / output.name)
probe = subprocess.run([ffmpeg, "-i", str(output)], capture_output=True, text=True).stderr
expected_size = "1920x1080"
if os.environ.get("QA_EXPECT_SOURCE_DIMENSIONS"):
    source_probe = subprocess.run([ffmpeg, "-i", str(source)], capture_output=True, text=True).stderr
    expected_size = re.search(r"Video:.*?\b(\d{3,5}x\d{3,5})\b", source_probe).group(1)
print("Expected output dimensions:", expected_size, flush=True)
if not re.search(r"Video:.*" + expected_size, probe) or "Audio:" not in probe:
    raise ValueError(probe)
subprocess.run([ffmpeg, "-v", "error", "-xerror", "-i", str(output), "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"], check=True)
events = []
if sys.platform.startswith("linux") and os.environ.get("QA_LIVE_RECORDING"):
    from qa_live_recording_sync import live_recording_markers
    events = live_recording_markers(ffmpeg, output)
for marker in ([] if events else markers):
    start = marker - 1
    common = [ffmpeg, "-v", "error", "-ss", str(start), "-i", str(output), "-t", "6" if os.environ.get("QA_LIVE_RECORDING") else "2"]
    pixels = subprocess.check_output(common + ["-an", "-vf", "crop=64:64:(iw-64)/2:(ih-64)/2,scale=1:1,format=gray", "-f", "rawvideo", "-"])
    samples = subprocess.check_output(common + ["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"])
    import struct
    pcm = [v[0] for v in struct.iter_unpack("<h", samples)]
    picture = next(i for i, value in enumerate(pixels) if value > 170) / 24
    sound = next(i for i, value in enumerate(pcm) if abs(value) > 2000) / 8000
    delta = round((picture - sound) * 1000, 1)
    events.append({"markerSeconds": marker, "audioVideoOffsetMs": delta})
(root / "sync.json").write_text(json.dumps(events, indent=2))
print(events)
if any(abs(event["audioVideoOffsetMs"]) > 85 for event in events):
    raise ValueError(events)
