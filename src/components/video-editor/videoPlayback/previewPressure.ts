import { PREVIEW_WINDOW_SECONDS } from "./proxyPlan";

type Sample = { at: number; time: number; rate: number; total: number; lost: number };

/** The Pixi ticker is parked during direct presentation. Sample the decoder
 * independently and ignore seeks, pauses, rate changes and missed timers. */
export class PreviewPressure {
	private previous?: Sample;
	private slow = 0;

	reset() {
		this.previous = undefined;
		this.slow = 0;
	}

	sample(next: Sample, warmingUp = false) {
		const prev = this.previous;
		this.previous = next;
		if (!prev) return false;
		const seconds = (next.at - prev.at) / 1000;
		const progress = (next.time - prev.time) / (seconds * next.rate);
		const total = next.total - prev.total;
		const lost = next.lost - prev.lost;
		if (
			seconds < 0.5 ||
			seconds > 3 ||
			next.rate !== prev.rate ||
			next.rate <= 0 ||
			!(progress >= 0 && progress <= 1.35) ||
			total < 0 ||
			lost < 0 ||
			lost > total
		) {
			this.slow = 0;
			return false;
		}
		// Frames above the display budget can legitimately be discarded at 2x.
		const expected = Math.min(total, 60 * seconds);
		const overloaded = progress < 0.85 || (total >= 10 && total - lost < expected * 0.85);
		this.slow = overloaded ? this.slow + 1 : Math.max(0, this.slow - 1);
		// Opening a large file can briefly drop frames while the timeline mounts.
		// Recheck at the end of warm-up unless the media clock itself is stalling.
		return overloaded && this.slow >= 3 && (!warmingUp || progress < 0.85);
	}
}

export function reliefWindow(start: number, time: number, duration: number, rate: number) {
	const end = start + PREVIEW_WINDOW_SECONDS;
	// Give the converter time to finish. Do not start a window about to expire.
	const target = duration - end >= 10 * rate ? end : start;
	if (target === start && end - time < 20 * rate) return null;
	return duration - Math.max(time, target) >= 10 * rate ? target : null;
}
