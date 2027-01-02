import { type ClipRegion, getClipSourceStartMs, sortClipRegions } from "./types";

/** Primary footage is a sequence. Source in-points survive every ripple edit. */
export function closeClipGaps(clips: ClipRegion[]): ClipRegion[] {
	return packClipSequence(sortClipRegions(clips));
}

/** Repack authored sequence order; trim positions must never determine clip order. */
export function packClipSequence(clips: ClipRegion[]): ClipRegion[] {
	let cursor = 0;
	return clips.map((clip) => {
		const duration = clip.endMs - clip.startMs;
		const next =
			clip.startMs === cursor
				? clip
				: {
						...clip,
						sourceStartMs: getClipSourceStartMs(clip),
						startMs: cursor,
						endMs: cursor + duration,
					};
		cursor += duration;
		return next;
	});
}

/** Insert by sequence index, independent of temporarily overlapping drag positions. */
export function reorderClipSequence(
	clips: ClipRegion[],
	id: string,
	sequenceIndex: number,
): ClipRegion[] {
	const ordered = sortClipRegions(clips);
	const activeIndex = ordered.findIndex((clip) => clip.id === id);
	if (activeIndex < 0 || !Number.isFinite(sequenceIndex)) return closeClipGaps(clips);
	const [active] = ordered.splice(activeIndex, 1);
	ordered.splice(Math.max(0, Math.min(ordered.length, Math.round(sequenceIndex))), 0, active);
	return packClipSequence(ordered);
}

function safeSpeed(clip: ClipRegion): number {
	return Number.isFinite(clip.speed) && clip.speed > 0 ? clip.speed : 1;
}

function mapWithinClip(time: number, before: ClipRegion, after: ClipRegion): number {
	const source = getClipSourceStartMs(before) + (time - before.startMs) * safeSpeed(before);
	return Math.round(
		Math.max(
			after.startMs,
			Math.min(
				after.endMs,
				after.startMs + (source - getClipSourceStartMs(after)) / safeSpeed(after),
			),
		),
	);
}

/** Map an anchor directly: rounding a tiny synthetic span can erase valid anchors. */
export function mapClipSequenceTime(
	time: number,
	before: ClipRegion[],
	after: ClipRegion[],
): number {
	if (before.length === 0) return time;
	const sorted = sortClipRegions(before);
	const owner = sorted.find((clip) => time >= clip.startMs && time < clip.endMs);
	const next = owner && after.find((clip) => clip.id === owner.id);
	if (owner && next) return mapWithinClip(time, owner, next);

	const beforeEnd = Math.max(...before.map((clip) => clip.endMs));
	const afterEnd = Math.max(0, ...after.map((clip) => clip.endMs));
	// Independently timed content beyond footage keeps its distance from the end.
	if (time >= beforeEnd) return Math.round(afterEnd + time - beforeEnd);
	const following = sorted.find(
		(clip) => clip.startMs >= time && after.some((nextClip) => nextClip.id === clip.id),
	);
	return following ? after.find((clip) => clip.id === following.id)!.startMs : afterEnd;
}

// A batch shares the same edit. Search surviving clips in original timeline
// order so a gap or deleted clip resolves to the following retained cut.
function createAnchorMapper(before: ClipRegion[], after: ClipRegion[]) {
	const ordered = sortClipRegions(before);
	const destinations = new Map<string, ClipRegion>();
	let afterEnd = 0;
	for (const clip of after) {
		if (!destinations.has(clip.id)) destinations.set(clip.id, clip);
		afterEnd = Math.max(afterEnd, clip.endMs);
	}
	const retained: { clip: ClipRegion; next: ClipRegion }[] = [];
	let beforeEnd = -Infinity;
	for (const clip of ordered) {
		// Overlapping previews or malformed spans need the original first-match rules.
		if (
			!Number.isFinite(clip.startMs) ||
			!Number.isFinite(clip.endMs) ||
			clip.startMs < beforeEnd ||
			clip.endMs <= clip.startMs
		)
			return null;
		beforeEnd = clip.endMs;
		const next = destinations.get(clip.id);
		if (next) retained.push({ clip, next });
	}
	return (time: number) => {
		if (!Number.isFinite(time)) return mapClipSequenceTime(time, before, after);
		if (time >= beforeEnd) return Math.round(afterEnd + time - beforeEnd);
		let low = 0;
		let high = retained.length;
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			if (retained[mid].clip.endMs <= time) low = mid + 1;
			else high = mid;
		}
		if (low === retained.length) return afterEnd;
		const { clip, next } = retained[low];
		return time < clip.startMs ? next.startMs : mapWithinClip(time, clip, next);
	};
}

/** Imported audio keeps its duration while its timeline anchor follows the edit. */
export function rippleRegionAnchors<T extends { startMs: number; endMs: number }>(
	regions: T[],
	before: ClipRegion[],
	after: ClipRegion[],
): T[] {
	const mapAnchor =
		regions.length > 1 && before.length ? createAnchorMapper(before, after) : null;
	return regions.map((region) => {
		const startMs = mapAnchor
			? mapAnchor(region.startMs)
			: mapClipSequenceTime(region.startMs, before, after);
		return { ...region, startMs, endMs: startMs + region.endMs - region.startMs };
	});
}

/** Map the retained footage covered by each connected effect through a sequence edit. */
export function rippleRegions<T extends { startMs: number; endMs: number }>(
	regions: T[],
	before: ClipRegion[],
	after: ClipRegion[],
): T[] {
	if (!regions.length || !before.length || !after.length) return [];
	// Preserve the first match for duplicate IDs, just like the original find.
	const destinations = new Map<string, ClipRegion>();
	for (const clip of after) {
		if (!destinations.has(clip.id)) destinations.set(clip.id, clip);
	}
	return regions.flatMap((region) => {
		// Reordering can reverse the original endpoints. Bound all retained
		// segments, dropping any that collapse after trimming or rounding.
		let startMs = Infinity;
		let endMs = -Infinity;
		for (const clip of before) {
			const start = Math.max(region.startMs, clip.startMs);
			const end = Math.min(region.endMs, clip.endMs);
			if (end <= start) continue;
			const next = destinations.get(clip.id);
			if (!next) continue;
			const mappedStart = mapWithinClip(start, clip, next);
			const mappedEnd = mapWithinClip(end, clip, next);
			if (mappedEnd > mappedStart) {
				startMs = Math.min(startMs, mappedStart);
				endMs = Math.max(endMs, mappedEnd);
			}
		}
		return endMs > startMs ? [{ ...region, startMs, endMs }] : [];
	});
}
