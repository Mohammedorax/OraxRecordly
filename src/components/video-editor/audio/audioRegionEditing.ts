import type { AudioRegion } from "../types";

export function changeAudioRegionSpan(
	region: AudioRegion,
	start: number,
	end: number,
): AudioRegion {
	if (!Number.isFinite(start) || !Number.isFinite(end)) return region;
	const requestedStart = Math.max(0, Math.round(start));
	const requestedEnd = Math.round(end);
	if (requestedEnd <= requestedStart) return region;

	const sourceStart = region.sourceStartMs ?? 0;
	// A left trim changes the in-point. Moving the whole clip, or shortening
	// its tail when the timeline shrinks, preserves the first audible sample.
	const trimsLeft = requestedEnd === region.endMs && requestedStart !== region.startMs;
	const startMs = trimsLeft
		? Math.max(requestedStart, region.startMs - sourceStart)
		: requestedStart;
	const sourceStartMs = trimsLeft ? sourceStart + startMs - region.startMs : sourceStart;
	const remaining = (region.sourceDurationMs ?? Infinity) - sourceStartMs;
	const endMs = Math.min(requestedEnd, startMs + remaining);
	return endMs > startMs ? { ...region, startMs, endMs, sourceStartMs } : region;
}

export function splitAudioRegion(region: AudioRegion, at: number, rightId: string): AudioRegion[] {
	const splitMs = Math.round(at);
	if (!Number.isFinite(splitMs) || splitMs <= region.startMs || splitMs >= region.endMs)
		return [region];
	const { fadeInMs, fadeOutMs, ...shared } = region;
	return [
		{ ...shared, endMs: splitMs, ...(fadeInMs !== undefined ? { fadeInMs } : {}) },
		{
			...shared,
			id: rightId,
			...(fadeOutMs !== undefined ? { fadeOutMs } : {}),
			startMs: splitMs,
			sourceStartMs: (region.sourceStartMs ?? 0) + splitMs - region.startMs,
		},
	];
}
