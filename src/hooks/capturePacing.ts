type CaptureTrack = MediaStreamTrack & {
	stats?: { discardedFrames: number; totalFrames: number };
};

// Sample the recorder's existing track on blob delivery. An unchanged screen
// can produce very few frames, so silence alone is not evidence of overload.
export function capturePacing(track: CaptureTrack, requested: number, timeslice = 250) {
	let previous: { time: number; total: number; lost: number } | undefined;
	let pressure = 0;
	let recovery = 0;
	let pending = false;
	let disabled = false;
	let rate = requested;
	let lastBlob: number | undefined;
	let late = false;
	return (recording: boolean, now = performance.now()) => {
		if (disabled || pending || requested <= 30) return;
		if (!recording || track.muted || track.readyState !== "live") {
			previous = undefined;
			lastBlob = undefined;
			late = false;
			pressure = recovery = 0;
			return;
		}
		if (lastBlob !== undefined && now - lastBlob > timeslice * 2) late = true;
		lastBlob = now;
		if (previous && now - previous.time < 1000) return;
		const delayed = late;
		late = false;
		try {
			const stats = track.stats;
			if (!stats || !track.getConstraints) return;
			const { totalFrames: total, discardedFrames: lost } = stats;
			const last = previous;
			previous = { time: now, total, lost };
			const frames = total - (last?.total ?? total);
			const drops = lost - (last?.lost ?? lost);
			if (!last || now - last.time > 3000 || frames < 10 || drops < 0 || drops > frames) {
				pressure = recovery = 0;
				return;
			}
			// Chromium can report zero discarded frames while encoding falls
			// behind. Require repeated late blobs during active video delivery.
			const encoderLate = delayed && frames >= 15;
			pressure = encoderLate || (drops >= 3 && drops / frames >= 0.1) ? pressure + 1 : 0;
			recovery = !delayed && drops === 0 && frames >= 10 ? recovery + 1 : 0;
			const next =
				pressure >= 2 ? 30 : recovery >= 12 ? Math.min(rate + 15, requested) : rate;
			if (next === rate) return;
			const constraints = track.getConstraints();
			pending = true;
			void track
				.applyConstraints({ ...constraints, frameRate: { ideal: next, max: next } })
				.then(() => {
					rate = next;
				})
				.catch(() => {
					disabled = true;
				})
				.finally(() => {
					previous = undefined;
					pending = false;
					pressure = recovery = 0;
				});
		} catch {
			// Optional statistics or constraints must never prevent a disk write.
			disabled = true;
		}
	};
}
