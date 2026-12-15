import { describe, expect, it } from "vitest";
import { cacheBudgetMiB, normalizePerformancePreferences } from "./performancePreferences";

describe("performance preferences", () => {
	it("defaults to adaptive playback and ignores corrupt input", () => {
		for (const data of [
			null,
			undefined,
			[],
			{ previewQuality: "4k", limitBackground: 0, reduceMotion: "false" },
		]) {
			expect(normalizePerformancePreferences(data)).toEqual({
				previewQuality: "auto",
				limitBackground: true,
				reduceMotion: false,
			});
		}
	});
	it("does not copy export or capture controls into playback preferences", () => {
		expect(
			normalizePerformancePreferences({
				previewQuality: "economy",
				limitBackground: false,
				reduceMotion: true,
				exportFps: 12,
			}),
		).toEqual({ previewQuality: "economy", limitBackground: false, reduceMotion: true });
	});
	it("bounds cache budgets for small and high-memory devices", () => {
		expect([0, 4, 8, 16, 32, 128].map(cacheBudgetMiB)).toEqual([96, 96, 192, 384, 512, 512]);
	});
});
