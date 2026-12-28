// The media remains the timeline clock. Recover only measured buffering debt,
// never seek over footage, and leave authored playback rates untouched.
export class PreviewRecovery {
	private previous?: { at: number; time: number; total: number; lost: number };
	private debt = 0;
	private healthy = 0;
	private frozenMs = 0;
	private retryAfter = 0;
	rate = 1;

	reset() {
		this.debt = 0;
		this.retryAfter = 0;
		this.rebase();
	}

	// A temporary proxy has different frame counters but shares timeline time.
	rebase() {
		this.previous = undefined;
		this.frozenMs = 0;
		this.healthy = 0;
		this.rate = 1;
	}

	update(now: number, timeMs: number, video: HTMLVideoElement, decodeBusy = false) {
		// Don't ask a saturated decoder for extra frames. Retain the measured
		// debt and keep detecting real stalls while waiting for headroom.
		if (decodeBusy) {
			this.rate = 1;
			this.healthy = 0;
		}
		const prev = this.previous;
		if (prev && now - prev.at < 1000) return;
		const quality = video.getVideoPlaybackQuality?.();
		const total = quality?.totalVideoFrames ?? 0;
		const lost = quality?.droppedVideoFrames ?? 0;
		this.previous = { at: now, time: timeMs, total, lost };
		if (!prev) return;
		const elapsed = now - prev.at;
		const progress = timeMs - prev.time;
		if (elapsed > 3000 || progress < 0 || progress > elapsed * 1.2) {
			this.reset();
			return decodeBusy ? false : undefined;
		}
		this.debt = Math.max(0, this.debt + elapsed - progress);
		const frames = total - prev.total;
		const drops = lost - prev.lost;
		// A starved decoder may count dropped frames even when no new
		// picture reaches the screen. Re-prime once at the same buffered
		// position, never skip over a gap or interrupt a working decoder.
		if (
			progress === 0 &&
			(frames === 0 || (frames > 0 && frames === drops)) &&
			(video.readyState === 1 || video.readyState === 2) &&
			video.networkState === 1 &&
			!video.paused &&
			!video.seeking &&
			!video.ended &&
			!video.error
		) {
			this.frozenMs += elapsed;
			if (this.frozenMs >= 3000 && now >= this.retryAfter) {
				const position = video.currentTime;
				const ranges = video.buffered;
				for (let i = 0; i < ranges.length; i++) {
					if (ranges.start(i) <= position && ranges.end(i) >= position + 1) {
						this.retryAfter = Number.POSITIVE_INFINITY;
						try {
							video.currentTime = position;
						} catch {
							// A source may detach during teardown. Do not break the render loop.
						}
						break;
					}
				}
			}
		} else {
			this.frozenMs = 0;
			// A working decoder may still be well below real time under load.
			// Require both new frames and clock movement before re-arming.
			if (progress > 0 && frames > 0 && this.retryAfter === Number.POSITIVE_INFINITY)
				this.retryAfter = now + 30000;
		}
		const advancing = progress >= elapsed * 0.97 && frames > 0 && drops >= 0;
		// Reuse the one-second sample. Never accelerate playback while the
		// decoder is busy, even when the encoder can safely use more CPU.
		if (decodeBusy) {
			return (
				advancing &&
				elapsed <= 1500 &&
				progress <= elapsed * 1.05 &&
				drops <= frames * 0.025
			);
		}
		const stable = advancing && drops <= frames * 0.05;
		this.healthy = stable ? this.healthy + 1 : 0;
		if (!stable || this.debt <= 80) this.rate = 1;
		else if (this.healthy >= 3 && this.debt >= 500) this.rate = 1.02;
	}
}
