# Playback, encoder and recording checks

Run from a checkout with installed dependencies. Use the same test machine and power mode for comparisons. Keep the window visible during playback and avoid running encodes or builds at the same time.

## 4K playback

Build with `npm run build:app`. Use a scratch directory with at least 1.25 GiB free. The test creates a separate profile and a synthetic 12-second 4K60 video for each run.

```powershell
$env:RECORDLY_PLAYBACK_TEST_DIR = (Resolve-Path .).Path
$env:RECORDLY_TEST_PREVIEW_PROXY = '0'
node_modules/.bin/playwright.cmd test --config playwright.electron.config.ts playback-perf --workers=1
$env:RECORDLY_TEST_PREVIEW_PROXY = '1'
node_modules/.bin/playwright.cmd test --config playwright.electron.config.ts playback-perf --workers=1
Remove-Item Env:RECORDLY_TEST_PREVIEW_PROXY,Env:RECORDLY_PLAYBACK_TEST_DIR
```

Record decoderDrops, advanced seconds and p95 independently. The proxy check requires playback to advance at least 90% of wall time, at least 30 non-dropped video frames per second and a return to the original at the same position within 150 ms after pause. The original-stream check retains the existing shared-runner thresholds.

## Encoder availability

Run one command matching the physical machine. The named encoder must encode and decode a test frame at both 320×180 and 3840×2160. Failure to initialize an optional driver is reported separately. The software encoder must work on every machine.

```text
node scripts/check-4k-encoders.mjs h264_nvenc
node scripts/check-4k-encoders.mjs h264_amf
node scripts/check-4k-encoders.mjs h264_qsv
```

This exercises the application’s FFmpeg arguments. Check the active display adapter separately on hybrid laptops. Encoder availability alone cannot establish which adapter Chromium uses for preview.

## Recording durability

- `node scripts/check-long-capture.mjs` streams an accelerated two-hour 160×90 12 fps timeline.
- `node scripts/check-long-capture.mjs --realtime` streams five minutes of 1080p30 at real-time speed.

Both tests use synthetic video and silent audio, the browser capture disk writer, final remux, full decoding, frame count and stream end checks. The reported peak is the Node test process RSS in bytes. Test hardware inputs, real clock drift and an unattended extended session separately. No screen or microphone is accessed.
