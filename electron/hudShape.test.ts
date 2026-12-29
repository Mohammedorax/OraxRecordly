import { describe, expect, it } from "vitest";
import { hudShape } from "./hudShape";

describe("opaque HUD window shape", () => {
	it("keeps the bar and open menu separate without covering empty space", () => {
		const bar = [177.4, 441.3, 683.2, 504];
		const menu = [252, 215, 552, 447];
		expect(hudShape([bar, menu], 860, 540)).toEqual([
			{ x: 177, y: 441, width: 507, height: 63 },
			{ x: 252, y: 215, width: 300, height: 232 },
		]);
	});
	it("clips partially visible surfaces and skips offscreen popovers", () => {
		expect(
			hudShape(
				[
					[-20, -2, 110, 70],
					[-200, -200, -100, -100],
				],
				100,
				50,
			),
		).toEqual([{ x: 0, y: 0, width: 100, height: 50 }]);
	});
	it("rejects malformed or excessive renderer input", () => {
		for (const value of [
			null,
			[],
			[[1, 2, 3]],
			[[0, 0, NaN, 20]],
			Array(33).fill([0, 0, 1, 1]),
		]) {
			expect(hudShape(value, 860, 540)).toEqual([]);
		}
	});
});
