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

	constructor(width: number, height: number, software = false) {
		// Bound the very first upload on software-rendered 4K previews.
		if (width * height > 1920 * 1080) this.level = software ? 3 : 1;
	}

	get quality(): Level {
		return levels[this.level];
	}

	resetSample() {
		this.frames.length = 0;
		this.slowSince = this.fastSince = null;
		this.lastEvaluation = -Infinity;
	}

	sample(now: number, targetFps: number) {
		this.frames.push(now);
		if (now - this.lastEvaluation < 500) return;
		this.lastEvaluation = now;
		// Retain the frame bracketing the start of the window, including when a
		// single frame took longer than two seconds.
		let first = 0;
		while (this.frames[first + 1] <= now - 2000) first++;
		if (first) this.frames.splice(0, first);
		const elapsed = now - this.frames[0];
		if (elapsed < 2000) return;
		const ratio = ((this.frames.length - 1) * 1000) / elapsed / targetFps;
		this.slowSince = ratio < 0.8 ? (this.slowSince ?? this.frames[0]) : null;
		this.fastSince = ratio >= 0.95 ? (this.fastSince ?? this.frames[0]) : null;
		if (now - this.lastChange < 5000) return;
		if (
			this.slowSince !== null &&
			now - this.slowSince >= 3000 &&
			this.level < levels.length - 1
		) {
			this.level++;
		} else if (this.fastSince !== null && now - this.fastSince >= 10000 && this.level > 0) {
			this.level--;
		} else {
			return;
		}
		this.lastChange = now;
		this.resetSample();
	}
}
