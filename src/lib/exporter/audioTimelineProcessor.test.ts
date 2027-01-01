import { expect, it } from "vitest";
import type { SpeedRegion, TrimRegion } from "@/components/video-editor/types";
import { AudioTimelineProcessor } from "./audioTimelineProcessor";

class TestTimeline extends AudioTimelineProcessor {
	build(trims: TrimRegion[], speeds: SpeedRegion[]) {
		return this.buildTimelineSlices(100, trims, speeds);
	}
}
const timeline = new TestTimeline();
const speed = (startMs: number, endMs: number, rate: SpeedRegion["speed"]): SpeedRegion => ({
	id: String(startMs),
	startMs,
	endMs,
	speed: rate,
});

it("retains first-match priority for nested and equally starting speed changes across trimmed gaps", () => {
	const speeds = [speed(0, 40, 2), speed(0, 20, 0.25), speed(10, 90, 1.5), speed(40, 80, 0.5)];
	const trims = [
		{ id: "a", startMs: 10, endMs: 30 },
		{ id: "b", startMs: 20, endMs: 50 },
	];
	expect(timeline.build(trims, speeds)).toEqual([
		{ sourceStartMs: 0, sourceEndMs: 10, speed: 2 },
		{ sourceStartMs: 50, sourceEndMs: 80, speed: 1.5 },
		{ sourceStartMs: 80, sourceEndMs: 90, speed: 1.5 },
		{ sourceStartMs: 90, sourceEndMs: 100, speed: 1 },
	]);
});

it("keeps input order and original comparisons for unsorted or malformed ranges", () => {
	const speeds = [speed(60, 120, 2), speed(Number.NaN, 30, 0.25), speed(-5, 75, 0.5)];
	const trims = [
		{ id: "a", startMs: 80, endMs: 90 },
		{ id: "b", startMs: 30, endMs: 20 },
		{ id: "c", startMs: 20, endMs: 60 },
	];
	expect(timeline.build(trims, speeds)).toEqual([
		{ sourceStartMs: 0, sourceEndMs: 20, speed: 0.5 },
		{ sourceStartMs: 60, sourceEndMs: 75, speed: 2 },
		{ sourceStartMs: 75, sourceEndMs: 80, speed: 2 },
		{ sourceStartMs: 90, sourceEndMs: 100, speed: 2 },
	]);
});
