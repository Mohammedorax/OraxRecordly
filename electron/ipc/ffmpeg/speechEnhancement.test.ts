import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ffmpeg from "ffmpeg-static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildSpeechEnhancementFilter,
	normalizeSpeechEnhancement,
} from "../../../src/lib/audioEnhancement";

const { recordingsDir, resolveMedia, approveOutput } = vi.hoisted(() => ({
	recordingsDir: vi.fn(),
	resolveMedia: vi.fn(),
	approveOutput: vi.fn(),
}));

vi.mock("../utils", () => ({ getRecordingsDir: recordingsDir }));
vi.mock("./binary", () => ({ getFfmpegBinaryPath: () => ffmpeg }));
vi.mock("../project/manager", () => ({
	resolveApprovedLocalMediaPath: resolveMedia,
	rememberApprovedLocalReadPath: approveOutput,
}));

import { enhanceSpeechAudio, isSpeechStorageFull } from "./speechEnhancement";

describe.skipIf(!ffmpeg || !existsSync(ffmpeg))("offline speech enhancement", () => {
	let directory: string;
	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-speech-test-"));
		recordingsDir.mockReturnValue(directory);
		resolveMedia.mockImplementation(async (input: string) => input);
		approveOutput.mockClear();
	});
	afterEach(async () => {
		await fs.rm(directory, { recursive: true, force: true });
	});

	it("preserves a marker and both channels at the original duration, and reuses the copy", async () => {
		const source = path.join(directory, "voice.wav");
		execFileSync(ffmpeg!, [
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=700:sample_rate=44100:duration=0.25",
			"-af",
			"adelay=1000:all=1,apad",
			"-t",
			"2",
			"-ac",
			"2",
			source,
		]);
		const original = await fs.readFile(source);
		const cache = path.join(directory, "enhanced-audio");
		await fs.mkdir(cache);
		const stalePartial = path.join(cache, "11111111-1111-1111-1111-111111111111.part.flac");
		const livePartial = path.join(cache, "22222222-2222-2222-2222-222222222222.part.flac");
		const projectCopy = path.join(cache, "project-copy.flac");
		await Promise.all(
			[stalePartial, livePartial, projectCopy].map((file) =>
				fs.writeFile(file, "preserve unless abandoned"),
			),
		);
		const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
		await fs.utimes(stalePartial, old, old);
		await fs.utimes(projectCopy, old, old);
		const [output, parallel] = await Promise.all([
			enhanceSpeechAudio(source),
			enhanceSpeechAudio(source),
		]);
		expect(path.dirname(output)).toBe(path.join(directory, "enhanced-audio"));
		expect(output).toBe(parallel);
		expect(await enhanceSpeechAudio(source)).toBe(output);
		expect(await fs.readFile(source)).toEqual(original);
		expect((await fs.readdir(cache)).sort()).toEqual(
			[path.basename(output), path.basename(livePartial), path.basename(projectCopy)].sort(),
		);
		expect(approveOutput).toHaveBeenCalledWith(output);
		const pcm = execFileSync(ffmpeg!, ["-v", "error", "-i", output, "-f", "s16le", "pipe:1"]);
		expect(pcm.length).toBe(2 * 48000 * 2 * 2);
		let onset = 0;
		while (onset < pcm.length / 4 && Math.abs(pcm.readInt16LE(onset * 4)) < 300) onset++;
		expect(Math.abs(onset - 48000)).toBeLessThan(48);
	}, 30_000);

	it("caches each customization separately and can bypass expensive stages", async () => {
		const source = path.join(directory, "custom.wav");
		execFileSync(ffmpeg!, [
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=700:sample_rate=48000:duration=1",
			"-ac",
			"2",
			source,
		]);
		const options = { noiseReductionDb: 0, highPassHz: 0, compressionRatio: 1, gainDb: -6 };
		const custom = await enhanceSpeechAudio(source, options);
		const standard = await enhanceSpeechAudio(source);
		expect(custom).not.toBe(standard);
		expect(await enhanceSpeechAudio(source, options)).toBe(custom);
		const before = execFileSync(ffmpeg!, ["-v", "error", "-i", source, "-f", "f32le", "-"]);
		const after = execFileSync(ffmpeg!, ["-v", "error", "-i", custom, "-f", "f32le", "-"]);
		expect(after.length).toBe(before.length);
		let powerIn = 0,
			powerOut = 0;
		for (let i = 0; i < before.length; i += 4) {
			powerIn += before.readFloatLE(i) ** 2;
			powerOut += after.readFloatLE(i) ** 2;
		}
		expect(Math.sqrt(powerOut / powerIn)).toBeCloseTo(10 ** (-6 / 20), 3);
	});

	it("reports volume exhaustion from the filesystem and FFmpeg, preserving the source", async () => {
		const source = path.join(directory, "saved.wav");
		await fs.writeFile(source, "untouched");
		const full = Object.assign(new Error("Out of space"), { code: "ENOSPC" });
		vi.spyOn(fs, "mkdir").mockRejectedValueOnce(full);
		try {
			await expect(enhanceSpeechAudio(source)).rejects.toBe(full);
			expect(isSpeechStorageFull(full)).toBe(true);
			expect(
				isSpeechStorageFull({ stderr: "Error writing trailer: No space left on device" }),
			).toBe(true);
			expect(isSpeechStorageFull({ code: "EACCES" })).toBe(false);
			expect(await fs.readFile(source, "utf8")).toBe("untouched");
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("cleans up partial output on failure and refuses an unapproved source", async () => {
		const bad = path.join(directory, "bad.wav");
		await fs.writeFile(bad, "invalid audio");
		await expect(enhanceSpeechAudio(bad)).rejects.toThrow();
		expect(await fs.readdir(path.join(directory, "enhanced-audio"))).toEqual([]);
		resolveMedia.mockResolvedValue(null);
		await expect(enhanceSpeechAudio(bad)).rejects.toThrow("Audio source is unavailable");
		expect(approveOutput).not.toHaveBeenCalled();
	});
});

it("bounds persisted and IPC customization before building the filter", () => {
	expect(
		normalizeSpeechEnhancement({
			noiseReductionDb: Infinity,
			highPassHz: -2,
			compressionRatio: 99,
			gainDb: "volume=100",
		}),
	).toEqual({
		noiseReductionDb: 6,
		highPassHz: 0,
		compressionRatio: 4,
		gainDb: 0,
	});
	expect(
		buildSpeechEnhancementFilter({
			noiseReductionDb: 0.0001,
			highPassHz: 0,
			compressionRatio: 1,
			gainDb: 0,
		}),
	).not.toContain("afftdn");
});
