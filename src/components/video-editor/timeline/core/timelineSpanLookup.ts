import type { Span } from "dnd-timeline";
import {
	type ClipPresentation,
	getEmbeddedCaptionSpan,
	getRegionDisplaySpan,
} from "./clipPresentation";

/** During a drag, clips may overlap or be out of order. Keep first-match semantics then. */
export function createTimelineSpanLookup(clips: ClipPresentation[]) {
	const ordered = clips.every(
		({ span }, i) =>
			Number.isFinite(span.start) &&
			Number.isFinite(span.end) &&
			span.start < span.end &&
			(i === 0 || clips[i - 1].span.end <= span.start),
	);
	function firstEndingAfter(time: number) {
		let low = 0;
		let high = clips.length;
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			if (clips[mid].span.end <= time) low = mid + 1;
			else high = mid;
		}
		return clips[low];
	}

	return {
		clipSpan(span: Span, index: number) {
			const clip = ordered ? clips[index] : undefined;
			// Keep the original interpolation (including floating-point rounding).
			// A mismatched item may cross a seam and need two different clips.
			if (clip && clip.span.start === span.start && clip.span.end === span.end) {
				return getRegionDisplaySpan(span, [clip]);
			}
			return getRegionDisplaySpan(span, clips);
		},
		captionSpan(span: Span) {
			if (!ordered) return getEmbeddedCaptionSpan(span, clips);
			const clip = firstEndingAfter(span.start);
			return clip ? getEmbeddedCaptionSpan(span, [clip]) : null;
		},
	};
}
