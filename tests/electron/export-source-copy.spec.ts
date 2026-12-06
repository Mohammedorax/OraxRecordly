import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { resolveFfmpegBinary } from "./helpers";
import { runSmokeExport } from "./smokeExport";

const execFileAsync = promisify(execFile);

function ffmpeg(args: string[]) {
	return execFileAsync(resolveFfmpegBinary(), ["-v", "error", "-nostdin", ...args], {
		encoding: "buffer",
		windowsHide: true,
		timeout: 60_000,
	});
}

async function videoHash(file: string) {
	const { stdout } = await ffmpeg([
		"-i",
		file,
		"-map",
		"0:v:0",
		"-c:v",
		"copy",
		"-f",
		"hash",
		"-hash",
		"sha256",
		"-",
	]);
	return stdout.toString().trim();
}

test("copies the original video packets and mixes an imported audio clip on the automatic route", async () => {
	const folder = test.info().outputPath("project");
	await fs.mkdir(folder, { recursive: true });
	const video = path.join(folder, "video.mp4");
	const tone = path.join(folder, "tone.wav");
	const project = path.join(folder, "mix.recordly");
	await ffmpeg([
		"-f",
		"lavfi",
		"-i",
		"testsrc2=size=320x180:rate=24",
		"-f",
		"lavfi",
		"-i",
		"anullsrc=r=48000:cl=mono",
		"-t",
		"2",
		"-c:v",
		"libx264",
		"-profile:v",
		"baseline",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		video,
	]);
	await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=1", tone]);
	await fs.writeFile(
		project,
		JSON.stringify({
			version: 2,
			videoPath: video,
			editor: {
				wallpaper: "#303030",
				showCursor: false,
				padding: 0,
				borderRadius: 0,
				backgroundBlur: 0,
				shadowIntensity: 0,
				audioRegions: [
					{
						id: "tone",
						audioPath: tone,
						trackIndex: 0,
						startMs: 500,
						endMs: 1500,
						volume: 0.5,
						fadeInMs: 150,
						fadeOutMs: 150,
						normalize: false,
					},
				],
			},
		}),
	);
	const run = await runSmokeExport({
		env: {
			RECORDLY_SMOKE_EXPORT_INPUT: video,
			RECORDLY_SMOKE_EXPORT_PROJECT: project,
			RECORDLY_TEST_RECORDINGS_DIR: folder,
			RECORDLY_SMOKE_EXPORT_QUALITY: "source",
			RECORDLY_SMOKE_EXPORT_USE_NATIVE: "1",
			RECORDLY_SMOKE_EXPORT_BACKEND: "auto",
		},
	});
	try {
		expect(run.report.success, JSON.stringify(run.report)).toBe(true);
		expect(run.report.metrics?.encoderName).toBe("source-video-copy");
		const original = await videoHash(video);
		expect(original).toMatch(/^SHA256=[a-f0-9]{64}$/i);
		expect(await videoHash(run.outputPath)).toBe(original);

		const sampleRate = 8000;
		const { stdout: pcm } = await ffmpeg([
			"-i",
			run.outputPath,
			"-map",
			"0:a:0",
			"-ar",
			String(sampleRate),
			"-ac",
			"1",
			"-f",
			"s16le",
			"-",
		]);
		function peak(start: number, end: number) {
			const slice = pcm.subarray(2 * start * sampleRate, 2 * end * sampleRate);
			expect(slice.length).toBe(Math.round((end - start) * sampleRate) * 2);
			let maximum = 0;
			for (let i = 0; i < slice.length; i += 2)
				maximum = Math.max(maximum, Math.abs(slice.readInt16LE(i)));
			return maximum;
		}
		expect(peak(0.1, 0.4)).toBeLessThan(20);
		expect(peak(0.6, 1.4)).toBeGreaterThan(500);
		expect(peak(1.6, 1.9)).toBeLessThan(20);
	} finally {
		await run.cleanup();
	}
});
