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
