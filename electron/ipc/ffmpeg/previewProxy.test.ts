import { describe, expect, it } from "vitest";
import { matchesProxy, previewByteLimit, proxyMedia } from "./previewProxy";

const video = {
	codec_type: "video",
	codec_name: "h264",
	width: 3840,
	height: 2160,
	pix_fmt: "yuv420p",
	start_time: "0",
	duration: "10",
	nb_frames: "600",
};
const preview = { ...video, width: 1280, height: 720 };
const audio = {
	codec_type: "audio",
	codec_name: "aac",
	sample_rate: "48000",
	channels: 2,
	start_time: "0",
	duration: "10.01",
};

describe("preview proxy validation", () => {
	it("bounds short previews without reserving the entire 15-minute budget", () => {
		expect(previewByteLimit(12)).toBeLessThan(17 * 1024 ** 2);
		expect(previewByteLimit(60)).toBeGreaterThan(previewByteLimit(12));
		expect(previewByteLimit(900)).toBe(512 * 1024 ** 2);
		for (const duration of [0, -1, NaN, Infinity, 901]) {
			expect(() => previewByteLimit(duration)).toThrow(RangeError);
		}
	});
	it("preserves native geometry, track duration and frame count", () => {
		const source = proxyMedia([video, audio]);
		expect(source).toBeTruthy();
		if (!source) return;
		expect(matchesProxy(source, [preview, audio])).toBe(true);
		expect(matchesProxy(source, [preview])).toBe(false);
		expect(matchesProxy(source, [{ ...preview, nb_frames: "599" }, audio])).toBe(false);
		expect(matchesProxy(source, [{ ...preview, width: 720, height: 1280 }, audio])).toBe(false);
		expect(matchesProxy(source, [preview, { ...audio, duration: "10.05" }])).toBe(false);
		expect(matchesProxy(source, [preview, { ...audio, sample_rate: "44100" }])).toBe(false);
	});

	it("accepts a silent portrait recording without inventing an audio track", () => {
		const source = proxyMedia([{ ...video, width: 2160, height: 3840 }]);
		expect(source).toBeTruthy();
		if (!source) return;
		const portrait = { ...preview, width: 720, height: 1280 };
		expect(matchesProxy(source, [portrait])).toBe(true);
		expect(matchesProxy(source, [portrait, audio])).toBe(false);
	});

	it("rejects mismatched origins, ambiguous streams and unsupported formats", () => {
		expect(proxyMedia([video, video])).toBeNull();
		expect(proxyMedia([video, audio, audio])).toBeNull();
		expect(proxyMedia([video, { ...audio, codec_name: "opus" }])).toBeNull();
		expect(proxyMedia([video, { ...audio, start_time: "0.03" }])).toBeNull();
		for (const change of [
			{ width: 1920 },
			{ duration: "901" },
			{ start_time: "-0.4" },
			{ nb_frames: "N/A" },
			{ color_transfer: "smpte2084" },
			{ sample_aspect_ratio: "4:3" },
			{ side_data_list: [{ rotation: 90 }] },
		])
			expect(proxyMedia([{ ...video, ...change }])).toBeNull();
	});
});
