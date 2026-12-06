import { describe, expect, it } from "vitest";
import type { NativeStaticLayoutExportOptions } from "./native-video";
import {
	createPacketGridValidator,
	getSourcePacketGrid,
	hasIdentityVideoLayout,
} from "./sourceVideoCopy";

const options: NativeStaticLayoutExportOptions = {
	allowSourceVideoCopy: true,
	inputPath: "recording.mp4",
	width: 1920,
	height: 1080,
	contentWidth: 1920,
	contentHeight: 1080,
	offsetX: 0,
	offsetY: 0,
	durationSec: 60,
	frameRate: 24,
	encodingMode: "balanced",
	bitrate: 8_000_000,
	backgroundColor: "#fff",
};
const stream = {
	codec_name: "h264",
	pix_fmt: "yuv420p",
	width: 1920,
	height: 1080,
	field_order: "progressive",
	sample_aspect_ratio: "1:1",
	start_pts: 0,
	duration_ts: 737280,
	time_base: "1/12288",
	avg_frame_rate: "24/1",
	r_frame_rate: "24/1",
	nb_frames: "1440",
	bit_rate: "345678",
};

describe("native MP4 packet copying", () => {
	it("accepts an opaque full-frame H.264 source even with an occluded wallpaper", () => {
		expect(
			hasIdentityVideoLayout({
				...options,
				backgroundImagePath: "wallpaper.png",
				backgroundBlurPx: 30,
			}),
		).toBe(true);
		expect(getSourcePacketGrid(stream, options)).toEqual({
			frameCount: 1440,
			ticksPerFrame: 512,
		});
	});
	it.each([
		{ allowSourceVideoCopy: false },
		{ contentWidth: 1280 },
		{ sourceCropX: 0 },
		{ sourceCropHeight: 1078 },
		{ offsetX: 1 },
		{ borderRadius: 0.1 },
		{ shadowIntensity: 0.5 },
		{ timelineMapPath: "map.csv" },
		{ zoomTelemetryPath: "zoom.csv" },
		{ cursorTelemetryPath: "cursor.csv" },
		{ zoomTelemetry: [{ timeMs: 0, scale: 1.1, x: 0.5, y: 0.5 }] },
	])("renders requested visual transformations and compression settings %o", (change) => {
		expect(hasIdentityVideoLayout({ ...options, ...change })).toBe(false);
	});
	it.each([
		{ codec_name: "vp9" },
		{ width: 1280 },
		{ pix_fmt: "yuv420p10le" },
		{ color_transfer: "smpte2084" },
		{ field_order: "tt" },
		{ field_order: undefined, profile: "High" },
		{ tags: { rotate: "90" } },
		{ sample_aspect_ratio: "4:3" },
		{ start_pts: 256 },
		{ side_data_list: [{ side_data_type: "Display Matrix" }] },
		{ avg_frame_rate: "24000/1001" },
		{ duration_ts: 737281 },
		{ nb_frames: "1439" },
		{ bit_rate: "12000000" },
	])("renders incompatible video metadata %o", (change) => {
		expect(getSourcePacketGrid({ ...stream, ...change }, options)).toBeNull();
	});
	it("checks actual presentation timestamps including reordered B-frames", () => {
		const v = createPacketGridValidator({ frameCount: 3, ticksPerFrame: 512 });
		expect(v.add("0,512")).toBe(true);
		expect(v.add("1024,512")).toBe(true);
		expect(v.isComplete()).toBe(false);
		expect(v.add("512,512")).toBe(true);
		expect(v.isComplete()).toBe(true);
		expect(v.add("512,512")).toBe(false);
	});
	it.each([
		"128,512",
		"0,1024",
		"-512,512",
		"1536,512",
		"N/A,512",
	])("rejects irregular packet %s", (line) => {
		expect(createPacketGridValidator({ frameCount: 3, ticksPerFrame: 512 }).add(line)).toBe(
			false,
		);
	});
});
