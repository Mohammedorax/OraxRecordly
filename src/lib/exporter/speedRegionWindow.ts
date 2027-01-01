import type { SpeedRegion } from "@/components/video-editor/types";

/**
 * Kept ranges normally advance through disjoint speed edits. Retain edits
 * spanning a cut, and leave ambiguous precedence to the caller's original path.
 * Divide in the caller's units to preserve video comparisons at fractional cuts.
 */
export function createSpeedRegionWindow(regions: SpeedRegion[], msPerUnit: 1 | 1000) {
	if (
		!regions.every(
			(region, index) =>
				Number.isFinite(region.startMs) &&
				Number.isFinite(region.endMs) &&
				region.endMs > region.startMs &&
				(index === 0 || regions[index - 1].endMs <= region.startMs),
		)
	)
		return undefined;

	let first = 0;
	let previousStart = -Infinity;
	return (start: number, end: number) => {
		if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
		if (start < previousStart) first = 0;
		previousStart = start;
		while (first < regions.length && regions[first].endMs / msPerUnit <= start) first++;
		let last = first;
		while (last < regions.length && regions[last].startMs / msPerUnit < end) last++;
		return regions.slice(first, last);
	};
}
