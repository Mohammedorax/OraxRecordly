import { describe, expect, it } from "vitest";
import type { SpeedRegion } from "@/components/video-editor/types";
import { buildEditedTrackSourceSegments } from "./editedTrackStrategy";
import { computeVideoSegments, splitVideoSegmentsBySpeed } from "./videoTimelineSegments";

describe("export speed windows", () => {
	const speeds: SpeedRegion[] = [
		{ id: "a", startMs: 100.25, endMs: 4800.125, speed: 1.5 },
		{ id: "b", startMs: 4800.125, endMs: 4800.5, speed: 2 },
		{ id: "c", startMs: 5200, endMs: 6000, speed: 0.5 },
	];
	const trims = [
		{ id: "one", startMs: 1000, endMs: 1450 },
		{ id: "two", startMs: 3000, endMs: 3200 },
		{ id: "three", startMs: 6000, endMs: 6200 },
	];

	it("matches the unordered fallback across cuts, fractional boundaries and source rewinds", () => {
		// Reversing disjoint edits changes no precedence but forces a full scan.
		const reversed = [...speeds].reverse();
		for (const cuts of [[], trims]) {
			expect(buildEditedTrackSourceSegments(7000, cuts, speeds)).toEqual(
				buildEditedTrackSourceSegments(7000, cuts, reversed),
			);
			const kept = computeVideoSegments(7, cuts);
			for (const segments of [kept, [...kept].reverse()]) {
				expect(splitVideoSegmentsBySpeed(segments, speeds)).toEqual(
					splitVideoSegmentsBySpeed(segments, reversed),
				);
			}
		}
	});

	it("retains distinct audio input and video chronological precedence on overlapping edits", () => {
		const overlapping: SpeedRegion[] = [
			{ id: "inner", startMs: 1000, endMs: 2000, speed: 2 },
			{ id: "outer", startMs: 0, endMs: 3000, speed: 0.5 },
		];
		expect(buildEditedTrackSourceSegments(3000, [], overlapping).map((s) => s.speed)).toEqual([
			0.5, 2, 0.5,
		]);
		expect(splitVideoSegmentsBySpeed(computeVideoSegments(3), overlapping)).toEqual([
			{ startSec: 0, endSec: 3, speed: 0.5 },
		]);
	});
});
