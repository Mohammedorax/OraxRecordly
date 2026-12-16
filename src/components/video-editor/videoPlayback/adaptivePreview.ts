const levels = ["full", "balanced", "performance", "economy"] as const;
type Level = (typeof levels)[number];
export type PreviewQuality = "auto" | Level;

const limits = { full: Infinity, balanced: 1080, performance: 720, economy: 540 };

/** Preserve the aspect ratio for portrait recordings and never upscale. */
export function previewResolution(width: number, height: number, density: number, level: Level) {
	const limit = limits[level];
	if (!(width > 0 && height > 0)) return density;
	return Math.min(
		density,
		limit / Math.min(width, height),
		(limit * 16) / 9 / Math.max(width, height),
	);
}

/** Two-second rolling frame rate. A seek, a background tab or a pause starts
 * a new sampling period without forgetting which tier was sustainable. */
export class AdaptivePreview {
	private level = 0;
	private frames: number[] = [];
	private lastChange = -Infinity;
	private lastEvaluation = -Infinity;
	private slowSince: number | null = null;
	private fastSince: number | null = null;
	private mediaSample: {
		at: number;
		time: number;
		frames: number;
		dropped: number;
		rate: number;
	} | null = null;
	private sourceFps = 0;

	constructor(width: number, height: number, software = false) {
		// A 4K frame is 32 MiB before scaling. Avoid starting at 1080p and
		// waiting for two successive downgrades on a saturated decoder.
		if (width * height > 1920 * 1080) {
			this.level = software ? 3 : width * height >= 3840 * 2160 ? 2 : 1;
		}
	}

	get quality(): Level {
		return levels[this.level];
	}

	resetSample() {
		this.frames.length = 0;
		this.slowSince = this.fastSince = null;
		this.lastEvaluation = -Infinity;
		this.mediaSample = null;
	}

	sample(now: number, targetFps: number, video?: HTMLVideoElement | null, proxy = false) {
		// Rendering above proxy resolution adds fill cost without restoring detail.
		const bestLevel = proxy ? levels.indexOf("performance") : 0;
		if (this.level < bestLevel) {
			this.level = bestLevel;
			this.resetSample();
		}
		this.frames.push(now);
		if (now - this.lastEvaluation < 500) return;
		this.lastEvaluation = now;
		// Ticker callbacks alone cannot tell whether playback is keeping up:
		// the renderer can present the same decoded frame many times. Estimate
		// source cadence in media time, counting dropped frames as well.
		let mediaProgress = 1;
		if (video && !video.paused && !video.seeking && video.playbackRate > 0) {
			const previous = this.mediaSample;
			const time = video.currentTime;
			const rate = video.playbackRate;
			const stats = video.getVideoPlaybackQuality?.();
			const frames = stats?.totalVideoFrames ?? 0;
			const dropped = stats?.droppedVideoFrames ?? 0;
			this.mediaSample = { at: now, time, frames, dropped, rate };
			if (previous && previous.rate === rate && time >= previous.time) {
				const advanced = time - previous.time;
				mediaProgress = (advanced * 1000) / (rate * (now - previous.at));
				// Audio can advance the clock while the decoder drops most frames.
				// Count only new drops, allowing surplus frames above the display target.
				const total = frames - previous.frames;
				const lost = dropped - previous.dropped;
				if (total >= 5 && lost > 0 && lost <= total) {
					const expected = Math.min(total, (targetFps * (now - previous.at)) / 1000);
					mediaProgress = Math.min(mediaProgress, (total - lost) / expected);
				}
				if (
					advanced >= 0.25 &&
					advanced * 1000 <= 1.25 * rate * (now - previous.at) &&
					total > 0
				) {
					const fps = (frames - previous.frames) / advanced;
					if (fps >= 1 && fps <= 240) {
						this.sourceFps = this.sourceFps ? this.sourceFps * 0.75 + fps * 0.25 : fps;
					}
				}
			}
			if (this.sourceFps) targetFps = Math.min(targetFps, this.sourceFps * rate);
		} else {
			this.mediaSample = null;
		}
		// Retain the frame bracketing the start of the window, including when a
		// single frame took longer than two seconds.
		let first = 0;
		while (this.frames[first + 1] <= now - 2000) first++;
		if (first) this.frames.splice(0, first);
		const elapsed = now - this.frames[0];
		if (elapsed < 2000) return;
		const ratio = Math.min(
			mediaProgress,
			((this.frames.length - 1) * 1000) / elapsed / targetFps,
		);
		this.slowSince = ratio < 0.8 ? (this.slowSince ?? this.frames[0]) : null;
		this.fastSince = ratio >= 0.95 ? (this.fastSince ?? this.frames[0]) : null;
		if (now - this.lastChange < 5000) return;
		if (
			this.slowSince !== null &&
			now - this.slowSince >= 3000 &&
			this.level < levels.length - 1
		) {
			this.level++;
		} else if (
			this.fastSince !== null &&
			now - this.fastSince >= 10000 &&
			this.level > bestLevel
		) {
			this.level--;
		} else {
			return;
		}
		this.lastChange = now;
		this.resetSample();
	}
}
