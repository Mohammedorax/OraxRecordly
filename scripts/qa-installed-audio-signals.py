"""Construct controlled waveforms and independently measure the installed editor's output."""
import array
import hashlib
import json
import math
import os
from pathlib import Path
import random
import shutil
import subprocess
import sys
import tempfile
import wave

OUT = Path("qa-audio-output").resolve()
OUT.mkdir(exist_ok=True)
RATE = 48000
FREQUENCIES = [220, 440, 660, 880, 1100, 1320]
FF = Path("node_modules/ffmpeg-static/ffmpeg" + (".exe" if os.name == "nt" else "")).resolve()
if not FF.is_file():
    FF = shutil.which("ffmpeg")


def ff(args, **kwargs):
    return subprocess.run([FF, "-nostdin", "-v", "error", *args], check=True, **kwargs)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def write_wave(path, samples):
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", ""))
        wav.writeframes(array.array("h", (round(x * 32767) for x in samples)).tobytes())


def prepare():
    root = Path(tempfile.mkdtemp(prefix="recordly-audio-edit-")).resolve()
    video, tones, speech = (root / n for n in ("silent-video.mp4", "six-tones.wav", "voiced-noise.wav"))
    ff(["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24", "-t", "6", "-an",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(video)])
    write_wave(tones, (0.3 * math.sin(2 * math.pi * FREQUENCIES[i // RATE] * i / RATE)
                       for i in range(6 * RATE)))
    randomizer = random.Random(74)

    def noisy_voice():
        for i in range(4 * RATE):
            t = i / RATE
            floor = 0.045 * math.sin(2 * math.pi * 30 * t) + 0.007 * randomizer.uniform(-1, 1)
            vowel = 0
            if 1 <= t < 3:
                envelope = 0.6 + 0.4 * math.sin(2 * math.pi * 3 * t)
                vowel = envelope * sum(math.sin(2 * math.pi * 150 * h * t) / h for h in range(1, 9)) * 0.19
            yield vowel + floor

    write_wave(speech, noisy_voice())
    fixture = dict(video=str(video), tones=str(tones), speech=str(speech), root=str(root),
                   tonesHash=digest(tones), speechHash=digest(speech))
    (OUT / "fixture.json").write_text(json.dumps(fixture, indent=2))


def decode(path):
    blob = ff(["-i", str(path), "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "8000",
               "-f", "s16le", "-"], capture_output=True).stdout
    samples = array.array("h")
    samples.frombytes(blob)
    return samples


def level(samples, hz):
    theta = 2 * math.pi * hz / 8000
    return abs(sum(x * complex(math.cos(i*theta), math.sin(i*theta))
                   for i, x in enumerate(samples))) / max(1, len(samples))


def verify():
    fixture = json.loads((OUT / "fixture.json").read_text())
    details = json.loads((OUT / "package-test.json").read_text())
    assert digest(fixture["tones"]) == fixture["tonesHash"] and digest(fixture["speech"]) == fixture["speechHash"]
    output = OUT / "output.mp4"
    ff(["-xerror", "-i", str(output), "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"])
    pcm = decode(output)
    assert abs(len(pcm)/8000-6) < 0.12, len(pcm)/8000
    windows = [(0.40, None), (1.2, 440), (1.65, 440), (2.25, None), (2.65, None),
               (3.2, 1100), (3.65, 1100), (4.2, 1320), (4.8, None), (5.5, None)]
    measurements = []
    for t, expected in windows:
        sample = pcm[round(t*8000):round((t+0.18)*8000)]
        rms = math.sqrt(sum(x*x for x in sample)/len(sample))
        powers = {f:level(sample, f) for f in FREQUENCIES}
        strongest = max(powers, key=powers.get)
        measurements.append(dict(t=t, expected=expected, strongest=strongest, rms=round(rms,1)))
        if expected:
            assert strongest == expected and powers[expected] > 100 and powers[expected] > 8 * max(v for f,v in powers.items() if f != expected), measurements
        else:
            assert rms < 25, measurements
    original, enhanced = map(decode, (fixture["speech"], details["enhancedCopy"]))
    assert abs(len(original)-len(enhanced)) <= 16, (len(original),len(enhanced))
    before = level(original[1600:6400],30)
    after = level(enhanced[1600:6400],30)
    voice_before = level(original[12000:16000],150)
    voice_after = level(enhanced[12000:16000],150)
    assert after < before * 0.65 and voice_after > voice_before * 0.35, (before,after,voice_before,voice_after)
    report = dict(durationSeconds=len(pcm)/8000, mp4Bytes=output.stat().st_size, timeline=measurements,
                  enhancement=dict(sourceSamples=len(original), enhancedSamples=len(enhanced),
                                   rumbleReductionDb=20*math.log10(max(after,1e-8)/before),
                                   speechFundamentalGainDb=20*math.log10(voice_after/voice_before)),
                  sourceHashPreserved=True)
    (OUT / "verification.json").write_text(json.dumps(report, indent=2))
    print(json.dumps(report,indent=2))


if __name__ == "__main__":
    {"prepare": prepare, "verify": verify}[sys.argv[1]]()
