import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";

const run = promisify(execFile);
const reserve = 512 * 1024 ** 2;
const partName = /^part-\d{4,}\.(mp4|webm)$/;

export async function splitSavedRecording(
	input: string,
	cache: string,
	root: string,
	seconds: number,
	tools: { ffmpeg: string; ffprobe: string },
) {
	if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 28800)
		throw new Error("Invalid split interval");
	const file = path.resolve(input);
	if (
		path.dirname(file) !== path.resolve(cache) ||
		!/^recording-\d+\.(webm|mp4)$/.test(path.basename(file))
	)
		throw new Error("Expected a saved recording");
	const original = await fs.lstat(file);
	if (!original.isFile() || !original.size) throw new Error("Recording missing");
	const extension = path.extname(file);
	const inputArgs = [
		"-protocol_whitelist",
		"file",
		"-f",
		extension === ".webm" ? "matroska" : "mov",
	];
	const controller = new AbortController();
	const inspect = async (target: string) => {
		const result = await run(
			tools.ffprobe,
			[
				"-v",
				"error",
				...inputArgs,
				"-show_entries",
				"format=duration:stream=codec_type",
				"-of",
				"json",
				target,
			],
			{ ...HIDDEN_WINDOW_OPTIONS, timeout: 30000, signal: controller.signal },
		);
		const { streams, format } = JSON.parse(result.stdout);
		const duration = Number(format.duration);
		if (
			!Number.isFinite(duration) ||
			duration <= 0 ||
			!streams.some((s: { codec_type: string }) => s.codec_type === "video")
		)
			throw new Error("Invalid segment");
		return {
			duration,
			audio: streams.filter((s: { codec_type: string }) => s.codec_type === "audio").length,
		};
	};
	const source = await inspect(file);
	if (source.duration <= seconds) return null;
	if (source.duration / seconds > 1500) throw new Error("Too many segments");
	const ensureSpace = async () => {
		const disk = await fs.statfs(root);
		return disk.bavail * disk.bsize;
	};
	if ((await ensureSpace()) < original.size * 1.1 + reserve)
		throw new Error("Insufficient space for recording parts");
	const staging = await fs.mkdtemp(path.join(root, ".recordly-split-"));
	// Bound the entire operation, including validation of every segment.
	// A succession of slow probes must not keep a deferred quit waiting for hours.
	const deadline = setTimeout(() => controller.abort(), 30 * 60_000);
	const monitor = setInterval(
		() =>
			void ensureSpace().then(
				(free) => {
					if (free < reserve) controller.abort();
				},
				() => controller.abort(),
			),
		3000,
	);
	try {
		// Use a relative output pattern so percent signs in the user's path are literal.
		await run(
			tools.ffmpeg,
			[
				"-nostdin",
				"-v",
				"error",
				"-xerror",
				"-n",
				...inputArgs,
				"-i",
				file,
				"-map",
				"0:v:0",
				"-map",
				"0:a?",
				"-c",
				"copy",
				"-f",
				"segment",
				"-segment_time",
				String(seconds),
				"-reset_timestamps",
				"1",
				"-segment_start_number",
				"1",
				"part-%04d" + extension,
			],
			{ ...HIDDEN_WINDOW_OPTIONS, cwd: staging, timeout: 1800000, signal: controller.signal },
		);
		const parts = await fs.readdir(staging);
		parts.sort();
		if (parts.length < 2 || parts.length > 1501)
			throw new Error("Recording has too few keyframes for splitting");
		let total = 0;
		for (const [index, name] of parts.entries()) {
			if (
				controller.signal.aborted ||
				name !== `part-${String(index + 1).padStart(4, "0")}${extension}`
			)
				throw new Error("Invalid recording part");
			const target = path.join(staging, name);
			if (!(await fs.lstat(target)).isFile()) throw new Error("Unsafe segment path");
			const part = await inspect(target);
			if (part.audio !== source.audio) throw new Error("Missing audio track");
			total += part.duration;
			const handle = await fs.open(target, "r+");
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
		}
		const current = await fs.lstat(file);
		if (
			controller.signal.aborted ||
			!current.isFile() ||
			current.size !== original.size ||
			current.dev !== original.dev ||
			current.ino !== original.ino ||
			current.mtimeMs !== original.mtimeMs ||
			Math.abs(total - source.duration) > 0.25 * parts.length
		)
			throw new Error("Recording changed or incomplete segments");
		const destination = path.join(
			root,
			path.parse(file).name + "-parts-" + randomUUID().slice(0, 8),
		);
		await fs.rename(staging, destination);
		return { count: parts.length, directory: destination };
	} catch (error) {
		if ((await fs.lstat(staging).catch(() => null))?.isDirectory()) {
			for (const name of await fs.readdir(staging))
				if (partName.test(name))
					await fs.unlink(path.join(staging, name)).catch(() => undefined);
			await fs.rmdir(staging).catch(() => undefined);
		}
		throw error;
	} finally {
		clearTimeout(deadline);
		clearInterval(monitor);
	}
}
