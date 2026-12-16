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
	it("bounds the initial transcode and disk reservation to thirty seconds", () => {
		expect(previewByteLimit(12)).toBeLessThan(17 * 1024 ** 2);
		expect(previewByteLimit(30)).toBeGreaterThan(previewByteLimit(12));
		expect(previewByteLimit(30)).toBeLessThan(30 * 1024 ** 2);
		for (const duration of [0, -1, NaN, Infinity, 31]) {
			expect(() => previewByteLimit(duration)).toThrow(RangeError);
		}
	});
	it.each([
		["hevc", 2560, 1440, 1280, 720],
		["av1", 5120, 2880, 1280, 720],
		["h264", 4320, 7680, 720, 1280],
		["hevc", 3440, 1440, 1204, 504],
	] as const)("matches the exact aspect of %s %i × %i", (codec_name, width, height, w, h) => {
		const source = proxyMedia([{ ...video, codec_name, width, height }]);
		expect(source?.size).toEqual({ width: w, height: h });
		if (!source) throw new Error("missing source");
		expect(matchesProxy(source, [{ ...preview, width: w, height: h }])).toBe(true);
		expect(
			matchesProxy(source, [{ ...preview, width: w, height: h, color_transfer: "bt709" }]),
		).toBe(false);
	});
	it("accepts the final window only at its true duration and chosen quality", () => {
		const source = proxyMedia([{ ...video, duration: "7210", nb_frames: "432600" }], 540);
		if (!source) throw new Error("missing source");
		const segment = { ...preview, width: 960, height: 540 };
		expect(matchesProxy(source, [segment], 7200)).toBe(true);
		expect(matchesProxy(source, [segment], 7080)).toBe(false);
		expect(matchesProxy(source, [preview], 7200)).toBe(false);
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
			{ width: 1920, height: 1080 },
			{ width: 8192, height: 8192 },
			{ width: 2561 },
			{ duration: "86401" },
			{ codec_name: "vp8" },
			{ pix_fmt: "yuv420p10le" },
			{ start_time: "-0.4" },
			{ nb_frames: "N/A" },
			{ color_transfer: "smpte2084" },
			{ sample_aspect_ratio: "4:3" },
			{ side_data_list: [{ rotation: 90 }] },
		])
			expect(proxyMedia([{ ...video, ...change }])).toBeNull();
	});
});
