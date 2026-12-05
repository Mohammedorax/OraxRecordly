"""Verify scoped WGC capture with a second, opaque test window covering the target."""
import ctypes
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import tkinter as tk
from ctypes import wintypes

helper, ffmpeg = map(Path, sys.argv[1:3])
user32 = ctypes.windll.user32
user32.SetProcessDPIAware()
user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
user32.GetAncestor.restype = wintypes.HWND

with tempfile.TemporaryDirectory() as directory:
    output = Path(directory) / "recording.mp4"
    window = tk.Tk()
    window.title("Recordly calibration red")
    window.geometry("400x240+24+24")
    window.configure(bg="#ff0000")
    window.update()
    handle = user32.GetAncestor(window.winfo_id(), 2)
    owner = wintypes.DWORD()
    user32.GetWindowThreadProcessId(wintypes.HWND(handle), ctypes.byref(owner))
    if not handle or owner.value != os.getpid():
        raise RuntimeError("Could not identify the calibration window")
    opts = dict(windowHandle=handle, captureSystemAudio=False, captureMic=False, fps=24, outputPath=str(output))
    proc = subprocess.Popen([str(helper), json.dumps(opts)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    ready = threading.Event()
    def read_output():
        for line in proc.stdout:
            print(line.decode(errors="replace").rstrip(), flush=True)
            if b"Recording started" in line:
                ready.set()
    thread = threading.Thread(target=read_output, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 25
        while not ready.is_set():
            window.update()
            if time.monotonic() > deadline or proc.poll() is not None:
                raise RuntimeError("Window capture did not start")
            time.sleep(.02)
        cover = tk.Toplevel(window)
        cover.title("Recordly calibration green")
        cover.geometry(window.geometry())
        cover.configure(bg="#00ff00")
        cover.attributes("-topmost", True)
        cover.lift()
        cover.update()
        until = time.monotonic() + 4
        while time.monotonic() < until:
            window.update()
            time.sleep(.03)
    finally:
        if proc.poll() is None:
            proc.stdin.write(b"stop\n")
            proc.stdin.flush()
            try:
                proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise
        thread.join(timeout=2)
        window.destroy()
    if proc.returncode:
        raise RuntimeError(f"Window capture exited with status {proc.returncode}")
    pixel = subprocess.check_output([str(ffmpeg), "-v", "error", "-ss", "2", "-i", str(output),
        "-an", "-vf", "crop=20:20:(iw-20)/2:(ih-20)/2,scale=1:1,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"])
    if len(pixel) != 3 or pixel[0] < 180 or pixel[1] > 60 or pixel[2] > 60:
        raise AssertionError(f"Selected red window was not isolated, center RGB {list(pixel)}")
    print(f"Occluded window remained red, center RGB {list(pixel)}")
