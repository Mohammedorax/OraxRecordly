import { describe, expect, it } from "vitest";
import {
	closeClipGaps,
	mapClipSequenceTime,
	packClipSequence,
	reorderClipSequence,
	rippleRegionAnchors,
	rippleRegions,
} from "./clipSequence";
import { changeClipSpan } from "./clipSpanChange";

const clips = [
	{ id: "a", startMs: 0, endMs: 2800, speed: 1 },
	{ id: "b", startMs: 2800, endMs: 6000, speed: 1 },
];
describe("contiguous clip sequence", () => {
	it("a trim keeps both sides of the cut at 2.8s while changing the source in-point", () => {
		const next = closeClipGaps([clips[0], changeClipSpan(clips[1], 3500, 6000, 6000)]);
		expect(next[0].endMs).toBe(2800);
		expect(next[1]).toMatchObject({ startMs: 2800, endMs: 5300, sourceStartMs: 3500 });
		expect(rippleRegions([{ startMs: 4000, endMs: 5000 }], clips, next)).toEqual([
			{ startMs: 3300, endMs: 4300 },
		]);
	});
	it("deleting footage ripples the remaining footage and connected effects", () => {
		const next = closeClipGaps([clips[1]]);
		expect(next[0]).toMatchObject({ startMs: 0, endMs: 3200, sourceStartMs: 2800 });
		expect(
			rippleRegions(
				[
					{ startMs: 500, endMs: 2000 },
					{ startMs: 3000, endMs: 4000 },
				],
				clips,
				next,
			),
		).toEqual([{ startMs: 200, endMs: 1200 }]);
	});
	it("slowing a clip pushes the next clip without overwriting its source", () => {
		const next = closeClipGaps([{ ...clips[0], speed: 0.5, endMs: 5600 }, clips[1]]);
		expect(next[1]).toMatchObject({ startMs: 5600, endMs: 8800, sourceStartMs: 2800 });
	});
	it("reordering preserves source in-points and closes every gap", () => {
		const next = closeClipGaps([
			clips[0],
			{ ...clips[1], sourceStartMs: 2800, startMs: -3200, endMs: 0 },
		]);
		expect(next.map((c) => [c.id, c.startMs, c.endMs, c.sourceStartMs])).toEqual([
			["b", 0, 3200, 2800],
			["a", 3200, 6000, 0],
		]);
	});
});

describe("connected sequence content", () => {
	it.each([2, 4, 8, 16])("retains imported audio at fractional %sx anchors", (speed) => {
		const before = [{ id: "a", startMs: 0, endMs: 6000, speed: 1 }];
		const after = [{ ...before[0], speed, endMs: 6000 / speed }];
		const audio = [{ id: "music", startMs: 1001, endMs: 5501, volume: 0.7 }];
		expect(rippleRegionAnchors(audio, before, after)).toEqual([
			{
				...audio[0],
				startMs: Math.round(1001 / speed),
				endMs: Math.round(1001 / speed) + 4500,
			},
		]);
	});
	it("preserves independently timed audio duration across a legacy gap", () => {
		const before = [clips[0], { ...clips[1], startMs: 3500, endMs: 6700 }];
		const after = closeClipGaps(before);
		expect(rippleRegionAnchors([{ startMs: 2000, endMs: 7000 }], before, after)).toEqual([
			{ startMs: 2000, endMs: 7000 },
		]);
		expect(mapClipSequenceTime(7200, before, after)).toBe(6500);
	});
	it("retains music anchored to deleted footage at the surviving cut", () => {
		const after = closeClipGaps([clips[1]]);
		expect(rippleRegionAnchors([{ startMs: 1000, endMs: 5000 }], clips, after)).toEqual([
			{ startMs: 0, endMs: 4000 },
		]);
	});
	it("preserves an effect spanning clips whose order is reversed", () => {
		const after = closeClipGaps([
			{ ...clips[1], sourceStartMs: 2800, startMs: -3200, endMs: 0 },
			clips[0],
		]);
		expect(
			rippleRegions([{ id: "annotation", startMs: 2000, endMs: 4000 }], clips, after),
		).toEqual([{ id: "annotation", startMs: 0, endMs: 6000 }]);
	});
	it("removes effects supported solely by deleted footage", () => {
		expect(
			rippleRegions([{ startMs: 0, endMs: 2000 }], clips, closeClipGaps([clips[1]])),
		).toEqual([]);
	});
});

describe("sequence insertion", () => {
	const threeClips = [
		{ id: "a", startMs: 0, endMs: 1000, speed: 1 },
		{ id: "b", startMs: 1000, endMs: 3000, speed: 1 },
		{ id: "c", startMs: 3000, endMs: 6000, speed: 1 },
	];
	it("moves the first clip after the middle one without skipping to the end", () => {
		expect(reorderClipSequence(threeClips, "a", 1)).toEqual([
			{ ...threeClips[1], startMs: 0, endMs: 2000, sourceStartMs: 1000 },
			{ ...threeClips[0], startMs: 2000, endMs: 3000, sourceStartMs: 0 },
			threeClips[2],
		]);
	});
	it("moves a middle clip to the start while preserving source footage", () => {
		const reordered = reorderClipSequence(threeClips, "b", 0);
		expect(reordered.map((clip) => clip.id)).toEqual(["b", "a", "c"]);
		expect(reordered[0]).toMatchObject({ startMs: 0, endMs: 2000, sourceStartMs: 1000 });
	});
});

it("reveals footage on a clip's left edge without changing sequence order", () => {
	const before = [
		{ id: "a", startMs: 0, endMs: 2000, sourceStartMs: 0, speed: 1 },
		{ id: "b", startMs: 2000, endMs: 3000, sourceStartMs: 4000, speed: 1 },
	];
	const edited = [before[0], changeClipSpan(before[1], -1000, 3000, 6000)];
	const after = packClipSequence(edited);
	expect(after).toEqual([
		before[0],
		{ ...before[1], startMs: 2000, endMs: 6000, sourceStartMs: 1000 },
	]);
	expect(rippleRegions([{ startMs: 2200, endMs: 2600 }], before, after)).toEqual([
		{ startMs: 5200, endMs: 5600 },
	]);
});

describe("connected effect destinations", () => {
	it("retains the first duplicate destination and ignores rounded-away spans", () => {
		const after = [
			{ ...clips[0], startMs: 200, endMs: 1600, sourceStartMs: 0, speed: 2 },
			clips[0],
		];
		const regions = [
			{ id: "effect", startMs: 100, endMs: 900 },
			{ id: "tiny", startMs: 1, endMs: 2 },
			{ id: "removed", startMs: 2800, endMs: 3000 },
		];
		expect(rippleRegions(regions, clips, after)).toEqual([
			{ id: "effect", startMs: 250, endMs: 650 },
		]);
		expect(rippleRegions(regions, clips, [])).toEqual([]);
	});
	it("keeps every effect on its source when reversing a large sequence", () => {
		const before = Array.from({ length: 1200 }, (_, i) => ({
			id: "clip" + i,
			startMs: i * 12000,
			endMs: (i + 1) * 12000,
			speed: 1,
		}));
		const after = packClipSequence([...before].reverse());
		const effects = Array.from({ length: 300 }, (_, i) => ({
			id: "zoom" + i,
			startMs: i * 48000 + 500,
			endMs: i * 48000 + 1500,
		}));
		expect(rippleRegions(effects, before, after)).toEqual(
			effects.map((effect, i) => {
				const startMs = (1199 - i * 4) * 12000 + 500;
				return { ...effect, startMs, endMs: startMs + 1000 };
			}),
		);
	});
});

// Keep the pre-indexing full scan as an independent oracle for the edit matrix.
it("matches the original effect bounds across cuts, speed changes and repeated IDs", () => {
	const before = Array.from({ length: 6 }, (_, i) => ({
		id: String(i),
		startMs: i * 1000,
		endMs: (i + 1) * 1000,
		sourceStartMs: i * 4000,
		speed: i % 2 ? 0.5 : 2,
	}));
	const effects = Array.from({ length: 23 }, (_, i) => ({
		id: String(i),
		startMs: i * 250,
		endMs: i * 250 + [1, 500, 2200][i % 3],
	}));
	for (const speed of [0.25, 1, 4]) {
		for (const order of [
			[0, 1, 2, 3, 4, 5],
			[4, 2, 1, 5],
			[3, 2, 3, 4, 1],
			[5, 0],
		]) {
			const after = order.map((index, i) => ({
				...before[index],
				speed,
				startMs: i * 1000,
				endMs: (i + 1) * 1000,
				sourceStartMs: before[index].sourceStartMs + (i % 2) * 125,
			}));
			const expected = effects.flatMap((effect) => {
				const retained = before.flatMap((clip) => {
					const next = after.find((item) => item.id === clip.id);
					const start = Math.max(effect.startMs, clip.startMs);
					const end = Math.min(effect.endMs, clip.endMs);
					if (!next || end <= start) return [];
					const map = (time: number) => {
						const source = clip.sourceStartMs + (time - clip.startMs) * clip.speed;
						const target = next.startMs + (source - next.sourceStartMs) / next.speed;
						return Math.round(Math.max(next.startMs, Math.min(next.endMs, target)));
					};
					const startMs = map(start);
					const endMs = map(end);
					return endMs > startMs ? [{ startMs, endMs }] : [];
				});
				if (!retained.length) return [];
				return [
					{
						...effect,
						startMs: Math.min(...retained.map((span) => span.startMs)),
						endMs: Math.max(...retained.map((span) => span.endMs)),
					},
				];
			});
			expect(rippleRegions(effects, before, after)).toEqual(expected);
		}
	}
});
