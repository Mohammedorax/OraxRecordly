// Chromium may report the requested 4K constraint until it delivers a frame.
// Attach only the already-authorized video track, never the microphone. The
// recorder owns the track, so removing the probe must not stop the stream.
export async function prepareCaptureTrack(track: MediaStreamTrack, settleWindowsAudio = false) {
	if (typeof document === "undefined" || track.readyState === "ended") return;
	const probe = document.createElement("video");
	probe.muted = true;
	probe.playsInline = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let settle: ReturnType<typeof setTimeout> | undefined;
	let finish: (() => void) | undefined;
	try {
		await new Promise<void>((resolve) => {
			finish = () => resolve();
			timer = setTimeout(finish, settleWindowsAudio ? 2400 : 1200);
			probe.onerror = finish;
			probe.onloadeddata = () => {
				// The Windows browser fallback can stall while the audio device
				// starts. Keep delivering frames before starting the recording clock.
				if (!settleWindowsAudio) resolve();
				else settle ??= setTimeout(resolve, 1600);
			};
			track.addEventListener("ended", finish, { once: true });
			probe.srcObject = new MediaStream([track]);
			void probe.play().catch(finish);
		});
	} catch {
		// If the probe is unavailable, MediaRecorder can still accept the track.
	} finally {
		clearTimeout(timer);
		clearTimeout(settle);
		if (finish) track.removeEventListener("ended", finish);
		probe.onloadeddata = probe.onerror = null;
		probe.pause();
		probe.srcObject = null;
	}
}
