import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import ffmpeg from "ffmpeg-static";

const require = createRequire(import.meta.url);
const ffprobe = require("ffprobe-static").path;
const root = path.resolve(".tmp");
await fs.mkdir(root, { recursive: true });
const dir = await fs.mkdtemp(path.join(root, "encoder-check-"));
const options = { windowsHide: true, timeout: 45000 };
const required = process.argv.slice(2);
try {
	const modulePath = path.join(dir, "native.cjs");
	await build({
		entryPoints: ["electron/ipc/nativeVideoExport.ts"],
		bundle: true,
		platform: "node",
		outfile: modulePath,
	});
	const { buildNativeVideoExportArgs, parseAvailableFfmpegEncoders } = require(modulePath);
	const available = parseAvailableFfmpegEncoders(
		execFileSync(ffmpeg, ["-hide_banner", "-encoders"], options).toString(),
	);
	const passed = new Set();
	for (const encoder of ["h264_nvenc", "h264_amf", "h264_qsv", "libx264"]) {
		if (!available.has(encoder)) {
			console.log(encoder, "not bundled");
			continue;
		}
		for (const [width, height] of [
			[320, 180],
			[3840, 2160],
		]) {
			const dest = path.join(dir, encoder + "-" + width + ".mp4");
			const args = buildNativeVideoExportArgs(
				encoder,
				{ width, height, frameRate: 30, bitrate: 15000000, encodingMode: "balanced" },
				dest,
			);
			const r = spawnSync(ffmpeg, args, {
				...options,
				input: Buffer.alloc(width * height * 4, 255),
			});
			if (r.status !== 0) {
				console.log(
					encoder,
					width,
					"unavailable",
					r.stderr?.toString().slice(0, 260),
					r.error?.code ?? "",
				);
				if (width === 3840) process.exitCode = 1;
				break;
			}
			const info = JSON.parse(
				execFileSync(
					ffprobe,
					[
						"-v",
						"error",
						"-count_frames",
						"-show_entries",
						"stream=width,height,nb_read_frames,codec_name",
						"-of",
						"json",
						dest,
					],
					options,
				),
			);
			assert.deepEqual(info.streams, [
				{ width, height, nb_read_frames: "1", codec_name: "h264" },
			]);
			console.log(encoder, width, "encoded and decoded");
			if (width === 3840) passed.add(encoder);
		}
	}
	for (const name of ["libx264", ...required])
		assert.ok(passed.has(name), "Requested encoder unavailable: " + name);
} finally {
	await fs.rm(dir, { force: true, recursive: true });
}
