import type { Span } from "dnd-timeline";

export const CLIP_SEAM_GAP_PX = 24;

/** Visual gutters never become gaps in the media timeline. */
export function getClipDisplaySpan(span: Span, allClips: Span[], msPerPixel: number): Span {
	if (!(msPerPixel > 0)) return span;
	const hasBefore = allClips.some((other) => other !== span && other.end <= span.start);
	const hasAfter = allClips.some((other) => other !== span && other.start >= span.end);
	return insetClip(span, msPerPixel, hasBefore, hasAfter);
}

function insetClip(span: Span, msPerPixel: number, hasBefore: boolean, hasAfter: boolean): Span {
	// Keep a visible body even for clips smaller than the normal seam gutter.
	const inset = Math.min((CLIP_SEAM_GAP_PX / 2) * msPerPixel, (span.end - span.start) / 3);
	return { start: span.start + (hasBefore ? inset : 0), end: span.end - (hasAfter ? inset : 0) };
}

export function buildClipPresentations(spans: Span[], msPerPixel: number): ClipPresentation[] {
	if (!(msPerPixel > 0)) return spans.map((span) => ({ span, displaySpan: span }));
	let earliestEnd = Infinity;
	let latestStart = -Infinity;
	for (const span of spans) {
		if (!Number.isFinite(span.start) || !Number.isFinite(span.end) || span.start >= span.end) {
			return spans.map((clip) => ({
				span: clip,
				displaySpan: getClipDisplaySpan(clip, spans, msPerPixel),
			}));
		}
		earliestEnd = Math.min(earliestEnd, span.end);
		latestStart = Math.max(latestStart, span.start);
	}
	// A positive-duration span cannot satisfy either comparison against itself.
	return spans.map((span) => ({
		span,
		displaySpan: insetClip(
			span,
			msPerPixel,
			earliestEnd <= span.start,
			latestStart >= span.end,
		),
	}));
}

export function getEmbeddedCaptionSpan(
	span: Span,
	clips: { span: Span; displaySpan: Span }[],
): Span | null {
	const clip = clips.find((clip) => span.start < clip.span.end && span.end > clip.span.start);
	if (!clip) return null;
	const start = mapSpanTime(Math.max(span.start, clip.span.start), clip.span, clip.displaySpan);
	const end = mapSpanTime(Math.min(span.end, clip.span.end), clip.span, clip.displaySpan);
	return end > start ? { start, end } : null;
}

export type ClipPresentation = { span: Span; displaySpan: Span };

/** Preserve the first match even if a drag preview temporarily shares a start time. */
export function indexClipsByStart(clips: ClipPresentation[]): Map<number, ClipPresentation> {
	const byStart = new Map<number, ClipPresentation>();
	for (const clip of clips) {
		const { start } = clip.span;
		if (!byStart.has(start)) byStart.set(start, clip);
	}
	return byStart;
}

function mapSpanTime(time: number, from: Span, to: Span): number {
	if (from.end <= from.start) return to.start;
	return to.start + ((time - from.start) / (from.end - from.start)) * (to.end - to.start);
}

/**
 * Intentionally skip across split-clip gaps, following iMovie-like logic:
 * gaps consume zero timeline time (e.g. 2.8s → 2.8s), with no simulated playback.
 */
export function getPlayheadDisplayTime(
	time: number,
	clips: ClipPresentation[],
	edge: "start" | "end" = "start",
): number {
	if (edge === "end") {
		const ending = clips.find(({ span }) => time > span.start && time <= span.end);
		if (ending) return mapSpanTime(time, ending.span, ending.displaySpan);
	}
	const clip =
		clips.find(({ span }) => time >= span.start && time < span.end) ??
		clips.find(({ span }) => time === span.end);
	if (!clip) return time;
	return mapSpanTime(time, clip.span, clip.displaySpan);
}

/** Scrubbing a shared gutter selects the cut, which has no media duration. */
export function getTimeAtClipSeam(time: number, clips: ClipPresentation[]): number {
	const byStart = indexClipsByStart(clips);
	for (const left of clips) {
		const right = byStart.get(left.span.end);
		if (right && time >= left.displaySpan.end && time <= right.displaySpan.start) {
			return right.span.start;
		}
	}
	const clip = clips.find(
		({ displaySpan }) => time >= displaySpan.start && time <= displaySpan.end,
	);
	return clip ? mapSpanTime(time, clip.displaySpan, clip.span) : time;
}

/** Both sides of a cut share a timestamp, but occupy different visual edges. */
export function getRegionDisplaySpan(span: Span, clips: ClipPresentation[]): Span {
	return {
		start: getPlayheadDisplayTime(span.start, clips, "start"),
		end: getPlayheadDisplayTime(span.end, clips, "end"),
	};
}

// A drag projects every target against the same preview. Only ordered,
// non-overlapping clips have an unambiguous binary lookup.
function snapTargetProjector(clips: ClipPresentation[]) {
	let previousEnd = -Infinity;
	for (const { span } of clips) {
		if (
			!Number.isFinite(span.start) ||
			!Number.isFinite(span.end) ||
			span.start < previousEnd ||
			span.end <= span.start
		)
			return getPlayheadDisplayTime;
		previousEnd = span.end;
	}
	return orderedTargetTime;
}

function orderedTargetTime(time: number, clips: ClipPresentation[], side: "start" | "end") {
	let low = 0;
	let high = clips.length;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (clips[mid].span.end < time) low = mid + 1;
		else high = mid;
	}
	let clip = clips[low];
	if (!clip || time < clip.span.start || !Number.isFinite(time)) return time;
	// At a shared seam the start grip belongs to the right clip and the end
	// grip to the left. At an isolated end both grips follow the left clip.
	if (side === "start" && time === clip.span.end && clips[low + 1]?.span.start === time) {
		clip = clips[low + 1];
	}
	return mapSpanTime(time, clip.span, clip.displaySpan);
}

/** A small screen-space magnet; moving farther away releases it without changing duration. */
export function snapRegionSpan(
	span: Span,
	targets: number[],
	clips: ClipPresentation[],
	msPerPixel: number,
	edge?: "start" | "end",
): Span {
	if (!(msPerPixel > 0)) return span;
	const projectTarget = targets.length > 1 ? snapTargetProjector(clips) : getPlayheadDisplayTime;
	let best = 8 * msPerPixel;
	let delta = 0;
	for (const side of edge ? [edge] : (["start", "end"] as const)) {
		const position = getPlayheadDisplayTime(span[side], clips, side);
		for (const target of targets) {
			const distance = Math.abs(position - projectTarget(target, clips, side));
			if (distance <= best) {
				best = distance;
				delta = target - span[side];
			}
		}
	}
	return edge
		? { ...span, [edge]: span[edge] + delta }
		: { start: span.start + delta, end: span.end + delta };
}

// Only the active drag or resize needs targets. Keep their insertion order:
// snapRegionSpan uses the last match when distances are equal.
export function createSnapTargetReader(
	regions: { id: string; start: number; end: number }[],
	id: string,
) {
	let cached: number[] | undefined;
	return () => {
		if (!cached) {
			const targets = new Set<number>();
			for (const region of regions) {
				if (region.id === id) continue;
				targets.add(region.start);
				targets.add(region.end);
			}
			cached = [...targets];
		}
		return cached;
	};
}
