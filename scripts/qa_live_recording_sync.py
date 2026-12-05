"""Measure actual playback timestamps in a screen recording of the three calibration pulses."""

import re
import subprocess


def live_recording_markers(ffmpeg, output):
    def decode(*args):
        return subprocess.run([ffmpeg, "-nostdin", "-hide_banner", "-i", str(output), *args],
                              capture_output=True, check=True)

    # Reading a flat PCM byte stream discards gaps in MediaRecorder Opus timestamps.
    # The silence filter reports timestamps on the presentation clock, as a player sees them.
    audio = decode("-map", "0:a:0", "-af", "silencedetect=n=-36dB:d=0.2", "-f", "null", "-")
    events = re.findall(r"silence_(start|end): ([\d.]+)", audio.stderr.decode(errors="replace"))
    tones = [float(t) for (kind, t), (next_kind, next_t) in zip(events, events[1:])
             if kind == "end" and next_kind == "start" and 0.12 <= float(next_t) - float(t) <= 0.45]
    video = decode("-map", "0:v:0", "-vf", "fps=24:start_time=0,crop=64:64:(iw-64)/2:(ih-64)/2,scale=1:1:flags=area,format=gray",
                   "-f", "rawvideo", "-").stdout
    flashes = []
    start = None
    for frame, luminance in enumerate(video):
        if start is None and luminance > 165:
            start = frame
        elif start is not None and luminance <= 165:
            if 3 <= frame - start <= 11:
                flashes.append(start / 24)
            start = None

    def three_pulses(candidates):
        # Identify each track's three-event pattern independently. Extra UI changes
        # around startup and stop cannot serve as calibration events.
        choices = []
        for origin in candidates:
            if origin > 15:
                continue
            selected = [min(candidates, key=lambda t: abs(t - origin - delta))
                        for delta in (0, 148, 296)]
            spacing = max(abs(t-origin-d) for t, d in zip(selected, (0, 148, 296)))
            if spacing < 0.5:
                choices.append((spacing, selected))
        if not choices:
            raise ValueError(f"Calibration pulse pattern missing: {candidates}")
        return min(choices)[1]

    return [dict(markerSeconds=marker, videoSeconds=round(picture, 5), audioSeconds=sound,
                 audioVideoOffsetMs=round((picture - sound) * 1000, 1))
            for marker, picture, sound in zip((2, 150, 298), three_pulses(flashes), three_pulses(tones))]
