import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { exportNativeStaticLayoutVideo } from "./native-video";

const state = vi.hoisted(() => ({ root: "", probe: "", ffmpeg: "", rendered: [] as number[] }));
vi.mock("electron", () => ({
	app: { getPath: () => state.root, getAppPath: () => process.cwd(), isPackaged: false },
	powerSaveBlocker: { start: () => 1, stop: () => undefined, isStarted: () => true },
}));
vi.mock("../ffmpeg/binary", () => ({
	getFfprobeBinaryPath: () => state.probe,
	getFfmpegBinaryPath: () => state.ffmpeg,
}));
vi.mock("../nativeVideoExport", async (original) => {
	const native = await original<typeof import("../nativeVideoExport")>();
	return {
		...native,
		buildNativeCudaOverlayStaticLayoutArgs: () => ["-no_cuda_device"],
		buildNativePrecompositedStaticLayoutArgs: (
			...args: Parameters<typeof native.buildNativePrecompositedStaticLayoutArgs>
		) => {
			if (args[1] === "cuda") return ["-no_cuda_device"];
			state.rendered.push(args[0].startSec ?? 0);
			return native.buildNativePrecompositedStaticLayoutArgs(...args);
		},
		buildNativeScalePadStaticLayoutArgs: (
			...args: Parameters<typeof native.buildNativeScalePadStaticLayoutArgs>
		) => {
			state.rendered.push(args[0].startSec ?? 0);
			return native.buildNativeScalePadStaticLayoutArgs(...args);
		},
	};
});

it("resumes a real segmented CPU export after interruption and decodes all six seconds", async () => {
	const require = createRequire(import.meta.url);
	const ffmpeg = require("ffmpeg-static");
	state.rendered = [];
	state.probe = require("ffprobe-static").path;
	state.root = await fs.mkdtemp(path.join(os.tmpdir(), "resume-render-test-"));
	const options = {
		inputPath: path.resolve("tests/ui/fixtures/filmstrip.mp4"),
		width: 320,
		height: 180,
		contentWidth: 320,
		contentHeight: 180,
		offsetX: 0,
		offsetY: 0,
		frameRate: 30,
		durationSec: 6,
		chunkDurationSec: 2,
		bitrate: 1000000,
		encodingMode: "balanced" as const,
		backgroundColor: "#000000",
	};
	try {
		await expect(
			exportNativeStaticLayoutVideo(ffmpeg, options, () => {
				throw new Error("test interruption");
			}),
		).rejects.toThrow("test interruption");
		expect(state.rendered).toEqual([0]);
		const result = await exportNativeStaticLayoutVideo(ffmpeg, options);
		expect(result.metrics.chunks.map((part) => part.restored)).toEqual([true, false, false]);
		expect(state.rendered).toEqual([0, 2, 4]);
		const { stdout } = await promisify(execFile)(
			state.probe,
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-count_frames",
				"-show_entries",
				"stream=duration,nb_read_frames",
				"-of",
				"json",
				result.outputPath,
			],
			{ windowsHide: true },
		);
		const video = JSON.parse(stdout).streams[0];
		expect(Number(video.nb_read_frames)).toBe(180);
		expect(Number(video.duration)).toBeCloseTo(6, 2);
		expect(await fs.readdir(state.root)).toEqual([path.basename(result.outputPath)]);
	} finally {
		await fs.rm(state.root, { recursive: true, force: true });
	}
}, 45000);

it("resumes a 121 second static composite, muxes AAC once and removes checkpoints", async () => {
	const require = createRequire(import.meta.url);
	state.ffmpeg = require("ffmpeg-static");
	state.probe = require("ffprobe-static").path;
	state.root = await fs.mkdtemp(path.join(os.tmpdir(), "resume-audio-test-"));
	state.rendered = [];
	const run = promisify(execFile);
	const inputPath = path.join(state.root, "original.mp4");
	try {
		await run(
			state.ffmpeg,
			[
				"-nostdin",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"color=blue:s=160x90:r=10:d=121",
				"-f",
				"lavfi",
				"-i",
				"anullsrc=r=48000:cl=stereo:d=121",
				"-c:v",
				"libx264",
				"-threads",
				"2",
				"-preset",
				"ultrafast",
				"-c:a",
				"aac",
				inputPath,
			],
			{ windowsHide: true },
		);
		const options = {
			inputPath,
			width: 192,
			height: 108,
			contentWidth: 160,
			contentHeight: 90,
			offsetX: 16,
			offsetY: 8,
			frameRate: 10,
			durationSec: 121,
			bitrate: 150000,
			encodingMode: "balanced" as const,
			backgroundColor: "#ffffff",
			borderRadius: 6,
			audioOptions: {
				audioMode: "copy-source" as const,
				audioSourcePath: inputPath,
				audioSourceCodec: "aac",
				outputDurationSec: 121,
			},
		};
		await expect(
			exportNativeStaticLayoutVideo(state.ffmpeg, options, () => {
				throw new Error("interrupted");
			}),
		).rejects.toThrow("interrupted");
		const result = await exportNativeStaticLayoutVideo(state.ffmpeg, options);
		expect(state.rendered).toEqual([0, 120]);
		expect(result.metrics.chunks.map((part) => part.restored)).toEqual([true, false]);
		const { stdout } = await run(
			state.probe,
			[
				"-v",
				"error",
				"-count_frames",
				"-show_entries",
				"stream=codec_name,duration,nb_read_frames",
				"-of",
				"json",
				result.outputPath,
			],
			{ windowsHide: true },
		);
		const [video, audio] = JSON.parse(stdout).streams;
		expect(video.codec_name).toBe("h264");
		expect(Number(video.nb_read_frames)).toBe(1210);
		expect(audio.codec_name).toBe("aac");
		expect(Math.abs(Number(video.duration) - Number(audio.duration))).toBeLessThan(0.05);
		expect((await fs.readdir(state.root)).sort()).toEqual(
			["original.mp4", path.basename(result.outputPath)].sort(),
		);
	} finally {
		await fs.rm(state.root, { recursive: true, force: true });
	}
}, 60000);
