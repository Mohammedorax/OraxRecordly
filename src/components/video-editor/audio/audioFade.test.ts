import { describe, expect, it } from "vitest";
import { getAudioFadeDurations, getAudioFadeGain } from "./audioFade";

describe("imported audio fades", () => {
	it("preserves unity gain on legacy clips and applies both slopes on edited clips", () => {
		expect(getAudioFadeDurations({}, 1000)).toEqual({ fadeIn: 0, fadeOut: 0 });
		const { fadeIn, fadeOut } = getAudioFadeDurations({ fadeInMs: 200, fadeOutMs: 400 }, 1000);
		expect(
			[0, 100, 500, 800, 1000].map((point) => getAudioFadeGain(point, 1000, fadeIn, fadeOut)),
		).toEqual([0, 0.5, 1, 0.5, 0]);
	});

	it("scales overlapping fades proportionally after trimming", () => {
		expect(getAudioFadeDurations({ fadeInMs: 900, fadeOutMs: 100 }, 300)).toEqual({
			fadeIn: 225,
			fadeOut: 75,
		});
	});
});
