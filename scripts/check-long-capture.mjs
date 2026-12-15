import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import ffmpeg from "ffmpeg-static";

const require = createRequire(import.meta.url);
const probe = require("ffprobe-static").path;
const options = { windowsHide: true };
// Default: accelerate a two-hour timeline. --realtime runs a five-minute
// 1080p30 capture at wall-clock speed without touching any physical inputs.
const realtime = process.argv.includes("--realtime");
const seconds = realtime ? 300 : 7200;
const fps = realtime ? 30 : 12;
const size = realtime ? "1920x1080" : "160x90";
const root = path.resolve(".tmp");
await fs.mkdir(root, { recursive: true });
const dir = await fs.mkdtemp(path.join(root, "long-capture-"));
const file = path.join(dir, "writer.cjs");
let child;
let closed;
try {
	await build({
		entryPoints: ["electron/ipc/recording/browserCapture.ts"],
		bundle: true,
		platform: "node",
		outfile: file,
	});
	const { beginBrowserCapture } = require(file);
	const capture = await beginBrowserCapture(dir, "recording-1.mp4");
	let bytes = 0,
		chunks = 0,
		peak = 0;
	const started = performance.now();
	child = spawn(
		ffmpeg,
		[
			"-nostdin",
			"-v",
			"error",
			...(realtime ? ["-re"] : []),
			"-f",
			"lavfi",
			"-i",
			`color=c=navy:s=${size}:r=${fps}:d=${seconds},drawbox=x=5:y=5:w=50:h=50:color=white:t=fill:enable='lt(mod(t,2),1)'`,
			"-f",
			"lavfi",
			"-i",
			`anullsrc=r=48000:cl=stereo:d=${seconds}`,
			"-c:v",
			"libx264",
			"-threads",
			"2",
			"-preset",
			"ultrafast",
			"-g",
			"24",
			"-c:a",
			"aac",
			"-movflags",
			"frag_keyframe+empty_moov",
			"-f",
			"mp4",
			"pipe:1",
		],
		{ ...options, stdio: ["ignore", "pipe", "inherit"] },
	);
	closed = once(child, "close");
	try {
		for await (const buf of child.stdout) {
			assert.equal(
				await capture.append(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)),
				false,
				"disk reserve reached",
			);
			chunks++;
			bytes += buf.length;
			peak = Math.max(peak, process.memoryUsage().rss);
		}
		assert.equal((await closed)[0], 0);
	} finally {
		await capture.close(false);
	}
	const elapsedSeconds = (performance.now() - started) / 1000;
	const output = await capture.save(ffmpeg, async (tmp) => {
		execFileSync(
			ffmpeg,
			[
				"-nostdin",
				"-xerror",
				"-v",
				"error",
				"-i",
				tmp,
				"-map",
				"0:v",
				"-map",
				"0:a",
				"-f",
				"null",
				"-",
			],
			options,
		);
	});
	const report = JSON.parse(
		execFileSync(
			probe,
			[
				"-v",
				"error",
				"-show_entries",
				"stream=codec_type,duration,start_time,nb_frames",
				"-of",
				"json",
				output,
			],
			options,
		),
	);
	const video = report.streams.find((s) => s.codec_type === "video");
	const audio = report.streams.find((s) => s.codec_type === "audio");
	console.log(JSON.stringify({ size, fps, elapsedSeconds, bytes, chunks, peak, video, audio }));
	if (realtime) assert.ok(elapsedSeconds >= seconds - 1 && elapsedSeconds < seconds * 1.1);
	assert.equal(Number(video.nb_frames), seconds * fps);
	for (const s of [video, audio]) assert.ok(Math.abs(Number(s.duration) - seconds) < 0.1);
	assert.ok(
		Math.abs(
			Number(video.duration) +
				Number(video.start_time) -
				Number(audio.duration) -
				Number(audio.start_time),
		) < 0.05,
	);
	assert.deepEqual((await fs.readdir(dir)).sort(), ["recording-1.mp4", "writer.cjs"]);
} finally {
	if (child && child.exitCode === null) child.kill();
	await closed?.catch(() => undefined);
	await fs.rm(dir, { recursive: true, force: true });
}
