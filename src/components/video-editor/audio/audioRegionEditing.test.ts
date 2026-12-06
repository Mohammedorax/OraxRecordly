import { describe, expect, it } from "vitest";
import { normalizeProjectEditor } from "../projectPersistence";
import type { AudioRegion } from "../types";
import { changeAudioRegionSpan, splitAudioRegion } from "./audioRegionEditing";

describe("imported audio editing", () => {
	const region: AudioRegion = {
		id: "audio-1",
		startMs: 2000,
		endMs: 6000,
		audioPath: "music.wav",
		volume: 0.7,
		trackIndex: 2,
		sourceDurationMs: 5500,
	};

	it("preserves source bounds across trim, move, split, and reopen", () => {
		const trimmed = changeAudioRegionSpan(region, 3200, 6000);
		expect(trimmed.sourceStartMs).toBe(1200);
		const moved = changeAudioRegionSpan(trimmed, 1000, 3800);
		expect(moved.sourceStartMs).toBe(1200);
		const [left, right] = splitAudioRegion(moved, 1800, "audio-2");
		expect(left).toMatchObject({
			id: "audio-1",
			sourceStartMs: 1200,
			startMs: 1000,
			endMs: 1800,
		});
		expect(right).toMatchObject({
			id: "audio-2",
			sourceStartMs: 2000,
			startMs: 1800,
			endMs: 3800,
			trackIndex: 2,
			volume: 0.7,
		});
		expect(normalizeProjectEditor({ audioRegions: [right] }).audioRegions[0]).toMatchObject(
			right,
		);
		expect(changeAudioRegionSpan(right, 1800, 9999).endMs).toBe(5300);
		expect(changeAudioRegionSpan(moved, 0, 3800).sourceStartMs).toBe(200);
	});

	it("retains the source start of older projects and ignores invalid splits", () => {
		const legacy = { ...region, sourceDurationMs: undefined };
		expect(changeAudioRegionSpan(legacy, 0, 6000)).toMatchObject({
			startMs: 2000,
			sourceStartMs: 0,
		});
		for (const split of [0, 2000, 6000, NaN])
			expect(splitAudioRegion(legacy, split, "other")).toEqual([legacy]);
	});
});
