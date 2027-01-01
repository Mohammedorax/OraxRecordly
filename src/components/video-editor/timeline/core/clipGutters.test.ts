import { describe, expect, it } from "vitest";
import { buildClipPresentations, getClipDisplaySpan } from "./clipPresentation";

describe("batch clip presentation", () => {
	it("matches individual gutters for unsorted touching, overlapping, gapped and repeated spans", () => {
		const shared = { start: 10, end: 20 };
		const spans = [
			shared,
			{ start: -5, end: 0 },
			{ start: 20, end: 22 },
			{ start: 3, end: 15 },
			{ ...shared },
			shared,
			{ start: 40, end: 41 },
		];
		for (const clips of [
			[],
			[shared],
			spans,
			[...spans, { start: 0, end: 0 }],
			[{ start: 8, end: 1 }],
			[{ start: NaN, end: 5 }],
			[{ start: 1, end: Infinity }],
		]) {
			for (const scale of [0, NaN, 0.001, 1, 100]) {
				const result = buildClipPresentations(clips, scale);
				expect(result).toEqual(
					clips.map((span) => ({
						span,
						displaySpan: getClipDisplaySpan(span, clips, scale),
					})),
				);
				result.forEach((clip, i) => {
					expect(clip.span).toBe(clips[i]);
				});
			}
		}
	});
	it("reserves only inward gutters at the edges of a long timeline", () => {
		const spans = Array.from({ length: 7200 }, (_, i) => ({
			start: i * 2000,
			end: (i + 1) * 2000,
		}));
		const clips = buildClipPresentations(spans, 8);
		expect(clips).toHaveLength(7200);
		for (const i of [0, 1, 3599, 7199])
			expect(clips[i].displaySpan).toEqual(getClipDisplaySpan(spans[i], spans, 8));
	});
});
