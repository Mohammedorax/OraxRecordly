import { expect, it } from "vitest";
import { mapClipSequenceTime, packClipSequence, rippleRegionAnchors } from "./clipSequence";
import type { ClipRegion } from "./types";

function check(before: ClipRegion[], after: ClipRegion[], times: number[]) {
	const audio = times.map((startMs, id) => ({
		id,
		startMs,
		endMs: startMs + 451.5,
		volume: 0.8,
	}));
	const expected = audio.map((region) => {
		const startMs = mapClipSequenceTime(region.startMs, before, after);
		return { ...region, startMs, endMs: startMs + region.endMs - region.startMs };
	});
	expect(rippleRegionAnchors(audio, before, after)).toEqual(expected);
}

it("matches single-anchor mapping across gaps, deletions, repeats, speed changes and end offsets", () => {
	const clips = Array.from({ length: 6 }, (_, i) => ({
		id: String(i),
		startMs: i * 1000,
		endMs: i * 1000 + 800,
		sourceStartMs: i * 3000,
		speed: i % 2 ? 0.5 : 2,
	})).reverse();
	const times = [-1, 0, 0.5, 799, 800, 801, 1000, 3250, 4700, 5800, 5900, Number.NaN];
	for (const order of [[0, 1, 2, 3, 4, 5], [5, 3, 1], [2, 1, 2, 0], []]) {
		for (const speed of [0.25, 1, 3, 0]) {
			const after = packClipSequence(order.map((i) => ({ ...clips[i], speed })));
			check(clips, after, times);
			check([], after, times);
			check([...clips, clips[0]], after, times);
			check([...clips, { ...clips[0], endMs: NaN }], after, times);
		}
	}
});

it("preserves audio placement across a large reordered sequence", () => {
	const clips = Array.from({ length: 1200 }, (_, i) => ({
		id: String(i),
		startMs: i * 1000,
		endMs: (i + 1) * 1000,
		speed: 1,
	}));
	check(
		clips,
		packClipSequence([...clips].reverse()),
		clips.map((c) => c.startMs + 0.5),
	);
});

it("keeps anchor positions and audio durations across seeded edits", () => {
	let seed = 73;
	function pick(limit: number) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * limit);
	}
	const speeds = [0.25, 0.5, 1, 1.5, 2, 4];
	for (let edit = 0; edit < 100; edit++) {
		const before = Array.from({ length: 20 }, (_, i) => ({
			id: String(i),
			startMs: i * 1000,
			endMs: (i + 1) * 1000 - pick(400),
			sourceStartMs: pick(80000),
			speed: speeds[pick(speeds.length)],
		}));
		const kept = before
			.filter(() => pick(4) !== 0)
			.map((c) => ({ ...c, speed: speeds[pick(speeds.length)] }));
		for (let i = kept.length - 1; i > 0; i--) {
			const j = pick(i + 1);
			[kept[i], kept[j]] = [kept[j], kept[i]];
		}
		const after = packClipSequence(kept);
		const audio = before.flatMap((c) =>
			[c.startMs, c.endMs, pick(22000)].map((startMs) => ({
				startMs,
				endMs: startMs + 1 + pick(5000),
				sourceStartMs: pick(1000),
				volume: 0.7,
			})),
		);
		const result = rippleRegionAnchors(audio, before, after);
		expect(result.map((r) => r.startMs)).toEqual(
			audio.map((r) => mapClipSequenceTime(r.startMs, before, after)),
		);
		expect(result.map((r) => r.endMs - r.startMs)).toEqual(
			audio.map((r) => r.endMs - r.startMs),
		);
	}
});
