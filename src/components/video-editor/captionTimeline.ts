import {
	type CaptionCue,
	type ClipRegion,
	getClipSourceEndMs,
	getClipSourceStartMs,
	sortClipRegions,
} from "./types";

export function captionSpanToSource(clip: ClipRegion, span: { start: number; end: number }) {
	const sourceTime = (time: number) =>
		Math.round(
			getClipSourceStartMs(clip) +
				(Math.max(clip.startMs, Math.min(clip.endMs, time)) - clip.startMs) * clip.speed,
		);
	return { startMs: sourceTime(span.start), endMs: sourceTime(span.end) };
}

// Binary search needs both edges to be ordered. Preserve original cue order
// for imported subtitles with nested or out-of-order intervals.
function hasOrderedEdges(cues: CaptionCue[]) {
	for (let i = 0; i < cues.length; i++) {
		const cue = cues[i];
		if (!cue || !Number.isFinite(cue.startMs) || !Number.isFinite(cue.endMs)) return false;
		if (i && (cue.startMs < cues[i - 1].startMs || cue.endMs < cues[i - 1].endMs)) return false;
	}
	return true;
}

function overlappingCues(cues: CaptionCue[], startMs: number, endMs: number) {
	let low = 0;
	let high = cues.length;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (cues[mid].endMs <= startMs) low = mid + 1;
		else high = mid;
	}
	let end = low;
	while (end < cues.length && cues[end].startMs < endMs) end++;
	return cues.slice(low, end);
}

export function projectCaptionCues(cues: CaptionCue[], clips: ClipRegion[]) {
	const ordered = clips.length > 1 && hasOrderedEdges(cues);
	return sortClipRegions(clips).flatMap((clip) => {
		const sourceStart = getClipSourceStartMs(clip);
		const sourceEnd = getClipSourceEndMs(clip);
		const candidates =
			ordered && Number.isFinite(sourceStart) && Number.isFinite(sourceEnd)
				? overlappingCues(cues, sourceStart, sourceEnd)
				: cues;
		return candidates.flatMap((cue) => {
			const start = Math.max(cue.startMs, sourceStart);
			const end = Math.min(cue.endMs, sourceEnd);
			if (start >= end) return [];
			return [
				{
					...cue,
					id: JSON.stringify([cue.id, clip.id]),
					sourceCueId: cue.id,
					sourceCue: cue,
					clip,
					startMs: clip.startMs + (start - sourceStart) / clip.speed,
					endMs: clip.startMs + (end - sourceStart) / clip.speed,
				},
			];
		});
	});
}

export function retimeCaptionFragment(
	fragment: ReturnType<typeof projectCaptionCues>[number],
	span: { start: number; end: number },
) {
	const mapped = captionSpanToSource(fragment.clip, span);
	// An unchanged clipped edge must not truncate the rest of the source cue.
	return {
		startMs: span.start === fragment.startMs ? fragment.sourceCue.startMs : mapped.startMs,
		endMs: span.end === fragment.endMs ? fragment.sourceCue.endMs : mapped.endMs,
	};
}
