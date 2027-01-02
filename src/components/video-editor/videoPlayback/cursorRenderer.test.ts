import { describe, expect, it, vi } from "vitest";
import type { CursorTelemetryPoint } from "../types";
import { getCursorVisualState } from "./cursorRenderer";

vi.mock("pixi.js", () => ({}));
vi.mock("pixi-filters/motion-blur", () => ({}));

function point(
	timeMs: number,
	interactionType: CursorTelemetryPoint["interactionType"] = "move",
): CursorTelemetryPoint {
	return { timeMs, cx: 0.2, cy: 0.4, interactionType, cursorType: "pointer" };
}

function visual(samples: CursorTelemetryPoint[], timeMs: number) {
	return getCursorVisualState(samples, timeMs, 200, 400);
}

describe("cursor click history", () => {
	it("handles pre-roll, ties, skipped samples, expired clicks and backward seeks", () => {
		const samples = [
			point(10, "click"),
			point(20),
			point(30, "double-click"),
			point(30, "right-click"),
			point(50, "mouseup"),
			point(900),
		];
		expect(visual(samples, 5).clickSample).toBeNull();
		expect(visual(samples, 10).clickSample).toBe(samples[0]);
		expect(visual(samples, 25).clickSample).toBe(samples[0]);
		expect(visual(samples, 230)).toEqual({
			cursorType: "pointer",
			interactionType: "right-click",
			clickSample: samples[3],
			clickBounceProgress: 0,
			clickProgress: 0.75,
		});
		expect(visual(samples, 901).clickSample).toBe(samples[3]);
		expect(visual(samples, 20).clickSample).toBe(samples[0]);
		expect(visual(samples, 0).clickSample).toBeNull();
	});

	it("refreshes after appends, truncation or replacing the recording while paused", () => {
		const samples = [point(0)];
		expect(visual(samples, 30).clickSample).toBeNull();
		samples.push(point(30, "middle-click"));
		expect(visual(samples, 30).clickSample).toBe(samples[1]);
		expect(visual([point(0), point(30)], 30).clickSample).toBeNull();
		samples.pop();
		expect(visual(samples, 30).clickSample).toBeNull();
	});

	it("preserves array order for unsorted input", () => {
		const samples = [point(20, "click"), point(40), point(10, "right-click")];
		expect(visual(samples, 15).clickSample).toBe(samples[2]);
		expect(visual(samples, 50).clickSample).toBe(samples[2]);
	});

	it("does not revisit old moves during uninterrupted playback", () => {
		const samples = Array.from({ length: 1000 }, (_, i) => point(i));
		expect(visual(samples, 998).clickSample).toBeNull();
		const read = vi.fn(() => "move");
		Object.defineProperty(samples[10], "interactionType", { get: read });
		expect(visual(samples, 999).clickSample).toBeNull();
		expect(read).not.toHaveBeenCalled();
	});
});
