import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_BYTES = 512 * 1024 * 1024;
const RESERVE_BYTES = 1024 * 1024 * 1024;

// Budget 6 Mbps for the 3.2 Mbps video, copied AAC and container overhead.
// Leave extra headroom for the encoder buffer and the final MP4 index.
export function previewByteLimit(seconds: number) {
	if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 900)
		throw new RangeError("Invalid preview duration");
	return Math.min(MAX_BYTES, 8 * 1024 ** 2 + Math.ceil(seconds * 750_000));
}

interface Stream {
	codec_type: string;
	codec_name: string;
	width?: number;
	height?: number;
	sample_aspect_ratio?: string;
	start_time?: string;
	duration?: string;
	nb_frames?: string;
	channels?: number;
	sample_rate?: string;
	pix_fmt?: string;
	color_transfer?: string;
	tags?: { rotate?: string };
	side_data_list?: { rotation?: number }[];
}

function near(a: unknown, b: unknown, tolerance = 0.002) {
	return Math.abs(Number(a) - Number(b)) <= tolerance;
}

/** A conservative subset. Never use a proxy that could change the editor's
 * geometry, colour interpretation, stream selection or time origin. */
export function proxyMedia(streams: Stream[], scale = 1) {
	const videos = streams.filter((stream) => stream.codec_type === "video");
	const audios = streams.filter((stream) => stream.codec_type === "audio");
	const [video] = videos;
	const [audio] = audios;
	if (videos.length !== 1 || audios.length > 1 || !video) return null;
	const duration = Number(video.duration);
	const frames = Number(video.nb_frames);
	const portrait = Number(video.height) > Number(video.width);
	if (
		video.codec_name !== "h264" ||
		video.pix_fmt !== "yuv420p" ||
		video.width !== (portrait ? 2160 : 3840) / scale ||
		video.height !== (portrait ? 3840 : 2160) / scale ||
		(video.sample_aspect_ratio && video.sample_aspect_ratio !== "1:1") ||
		["smpte2084", "arib-std-b67"].includes(video.color_transfer ?? "") ||
		Number(video.tags?.rotate ?? 0) !== 0 ||
		video.side_data_list?.some((side) => side.rotation) ||
		!near(video.start_time, 0) ||
		!(duration > 0 && duration <= 900) ||
		!Number.isSafeInteger(frames) ||
		frames < 1 ||
		frames > 61 * duration
	)
		return null;
	if (
		audio &&
		(audio.codec_name !== "aac" ||
			!near(audio.start_time, 0) ||
			!near(audio.duration, duration, 0.1))
	)
		return null;
	return { video, audio, portrait };
}

export function matchesProxy(
	source: NonNullable<ReturnType<typeof proxyMedia>>,
	streams: Stream[],
) {
	const result = proxyMedia(streams, 3);
	return (
		!!result &&
		result.portrait === source.portrait &&
		result.video.nb_frames === source.video.nb_frames &&
		near(result.video.duration, source.video.duration) &&
		Boolean(result.audio) === Boolean(source.audio) &&
		(!source.audio ||
			(result.audio?.channels === source.audio.channels &&
				result.audio?.sample_rate === source.audio.sample_rate &&
				near(result.audio?.duration, source.audio.duration)))
	);
}

export async function preparePreviewProxy(
	input: string,
	output: string,
	binaries: { ffmpeg: string; ffprobe: string },
	controller: AbortController,
) {
	const options = {
		signal: controller.signal,
		windowsHide: true,
		killSignal: "SIGKILL" as const,
		maxBuffer: 512 * 1024,
		timeout: 30_000,
	};
	const inputOptions = ["-protocol_whitelist", "file", "-f", "mov"];
	const probe = async (file: string): Promise<Stream[]> => {
		const { stdout } = await run(
			binaries.ffprobe,
			["-v", "error", ...inputOptions, "-show_streams", "-of", "json", file],
			options,
		);
		return JSON.parse(stdout).streams;
	};
	const original = await fs.stat(input);
	const source = proxyMedia(await probe(input));
	if (!source) throw new Error("Unsupported preview source");
	const dir = path.dirname(output);
	const available = async () => {
		const { bavail, bsize } = await fs.statfs(dir);
		return bavail * bsize;
	};
	const limit = previewByteLimit(Number(source.video.duration));
	if ((await available()) < limit + RESERVE_BYTES) throw new Error("Insufficient preview space");
	const monitor = setInterval(() => {
		void available().then(
			(bytes) => {
				if (bytes < RESERVE_BYTES) controller.abort();
			},
			() => controller.abort(),
		);
	}, 5000);
	try {
		// Keep native presentation times. AAC is copied packet-for-packet so
		// the preview cannot introduce a second encoder's delay.
		await run(
			binaries.ffmpeg,
			[
				"-nostdin",
				"-v",
				"error",
				"-xerror",
				"-n",
				"-threads",
				"2",
				...inputOptions,
				"-i",
				input,
				"-map",
				"0:v:0",
				"-map",
				"0:a:0?",
				"-map_metadata",
				"-1",
				"-map_chapters",
				"-1",
				"-vf",
				`scale=${source.portrait ? "720:1280" : "1280:720"}:flags=fast_bilinear`,
				"-vsync",
				"0",
				// Keep VFR recording timestamps rather than rounding to nominal FPS.
				"-enc_time_base:v",
				"-1",
				"-c:v",
				"libx264",
				"-preset",
				"veryfast",
				// Short-lived previews prioritize decoder latency over compression.
				// Avoid B-frame reorder buffers on playback and after every seek.
				"-tune",
				"fastdecode",
				"-bf",
				"0",
				"-threads",
				"2",
				"-crf",
				"21",
				"-g",
				"30",
				"-maxrate",
				"3200k",
				"-bufsize",
				"6400k",
				"-c:a",
				"copy",
				"-fs",
				String(limit),
				output,
			],
			{ ...options, timeout: 15 * 60_000 },
		);
		const result = await probe(output);
		const current = await fs.stat(input);
		if (
			original.size !== current.size ||
			original.mtimeMs !== current.mtimeMs ||
			original.ino !== current.ino ||
			original.dev !== current.dev ||
			(await fs.stat(output)).size > limit ||
			!matchesProxy(source, result)
		) {
			throw new Error("Preview does not match original");
		}
	} finally {
		clearInterval(monitor);
	}
}
