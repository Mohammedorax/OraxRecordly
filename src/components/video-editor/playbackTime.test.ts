import { expect, it } from "vitest";
import {
	type ClipRegion,
	findClipAtTimelineTime,
	getClipSourceEndMs,
	getClipSourceStartMs,
	mapSourceTimeToTimelineTime,
	mapTimelineTimeToSourceTime,
	sortClipRegions,
} from "./types";

// Independent linear reference for first match and the closest rounded boundary.
function originalMap(time: number, sorted: ClipRegion[]) {
	const rounded = Math.round(time);
	for (const clip of sorted) {
		if (time < clip.startMs || time >= clip.endMs) continue;
		const speed = Number.isFinite(clip.speed) && clip.speed > 0 ? clip.speed : 1;
		return Math.round(getClipSourceStartMs(clip) + (rounded - clip.startMs) * speed);
	}
	let value = rounded;
	let best = Infinity;
	for (const clip of sorted) {
		for (const [edge, target] of [
			[clip.startMs, getClipSourceStartMs(clip)],
			[clip.endMs, getClipSourceEndMs(clip)],
		]) {
			const distance = Math.abs(edge - rounded);
			if (distance < best) {
				best = distance;
				value = Math.round(target);
			}
		}
	}
	return value;
}

it("matches the linear lookup at seams, gaps, overlaps and malformed times", () => {
	const a = { id: "a", startMs: 0, endMs: 1000, speed: 0.5, sourceStartMs: 2000 };
	const b = { id: "b", startMs: 1000, endMs: 2500, speed: 2, sourceStartMs: 2000 };
	for (const clips of [
		[],
		[b, a],
		[{ ...b, startMs: 1100 }, a],
		[a, { ...b, startMs: 900 }],
		[b, a, { ...a, id: "duplicate" }],
		[a, { ...b, startMs: NaN }],
		[a, { ...b, endMs: Infinity }],
		[{ ...a, speed: 0 }, b],
	]) {
		const sorted = [...clips].sort((left, right) => left.startMs - right.startMs);
		sortClipRegions(clips).splice(0);
		for (const time of [
			-Infinity,
			-1,
			0,
			0.5,
			899,
			999.75,
			1000,
			1050,
			1100,
			2499.9,
			2500,
			Infinity,
			NaN,
		]) {
			expect(findClipAtTimelineTime(time, clips)).toBe(
				sorted.find((c) => time >= c.startMs && time < c.endMs) ?? null,
			);
			expect(mapTimelineTimeToSourceTime(time, clips)).toBe(originalMap(time, sorted));
		}
	}
});

it("keeps timeline priority for reused source footage after a caller changes its copy", () => {
	const clips = [
		{ id: "later", startMs: 500, endMs: 1000, speed: 1, sourceStartMs: 0 },
		{ id: "first", startMs: 0, endMs: 500, speed: 2, sourceStartMs: 0 },
	];
	sortClipRegions(clips).reverse();
	expect(mapSourceTimeToTimelineTime(300, clips)).toBe(150);
	expect(findClipAtTimelineTime(500, clips)).toBe(clips[0]);
});
