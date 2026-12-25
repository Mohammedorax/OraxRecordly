import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
	MAX_PREVIEW_SOURCE_SECONDS,
	PREVIEW_WINDOW_SECONDS,
	type ProxyQuality,
	proxySize,
} from "../../../src/components/video-editor/videoPlayback/proxyPlan";

const run = promisify(execFile);
const MAX_BYTES = 96 * 1024 * 1024;
const RESERVE_BYTES = 1024 * 1024 * 1024;

// Budget 6 Mbps for the 3.2 Mbps video, copied AAC and container overhead.
// Leave extra headroom for the encoder buffer and the final MP4 index.
export function previewByteLimit(seconds: number) {
	if (!Number.isFinite(seconds) || seconds <= 0 || seconds > PREVIEW_WINDOW_SECONDS)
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
	color_space?: string;
	color_primaries?: string;
	color_range?: string;
	tags?: { rotate?: string };
	side_data_list?: { rotation?: number }[];
}

function near(a: unknown, b: unknown, tolerance = 0.002) {
	return Math.abs(Number(a) - Number(b)) <= tolerance;
}

function frameTimes(csv: string, start: number, duration: number) {
	return csv
		.split(/\r?\n/)
		.map((row) => Number.parseFloat(row) - start)
		.filter((time) => time >= 0 && time < duration)
		.sort((a, b) => a - b);
}

/** A conservative subset. Never use a proxy that could change the editor's
 * geometry, colour interpretation, stream selection or time origin. */
export function proxyMedia(
	streams: Stream[],
	quality: ProxyQuality = 720,
	expected?: { width: number; height: number },
) {
	const videos = streams.filter((stream) => stream.codec_type === "video");
	const audios = streams.filter((stream) => stream.codec_type === "audio");
	const [video] = videos;
	const [audio] = audios;
	if (videos.length !== 1 || audios.length > 1 || !video) return null;
	const duration = Number(video.duration);
	const frames = Number(video.nb_frames);
	const size = expected ?? proxySize(video.width ?? 0, video.height ?? 0, quality);
	if (
		!size ||
		(expected
			? video.codec_name !== "h264" ||
				video.width !== expected.width ||
				video.height !== expected.height
			: !["h264", "hevc", "av1"].includes(video.codec_name)) ||
		video.pix_fmt !== "yuv420p" ||
		(video.sample_aspect_ratio && video.sample_aspect_ratio !== "1:1") ||
		["smpte2084", "arib-std-b67"].includes(video.color_transfer ?? "") ||
		Number(video.tags?.rotate ?? 0) !== 0 ||
		video.side_data_list?.some((side) => side.rotation) ||
		!near(video.start_time, 0) ||
		!(duration > 0 && duration <= MAX_PREVIEW_SOURCE_SECONDS) ||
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
	return { video, audio, size };
}

export function matchesProxy(
	source: NonNullable<ReturnType<typeof proxyMedia>>,
	streams: Stream[],
	start = 0,
) {
	const result = proxyMedia(streams, 720, source.size);
	const duration = Math.min(Number(source.video.duration) - start, PREVIEW_WINDOW_SECONDS);
	const whole = start === 0 && Number(source.video.duration) <= PREVIEW_WINDOW_SECONDS;
	return (
		!!result &&
		result.video.color_transfer === source.video.color_transfer &&
		result.video.color_primaries === source.video.color_primaries &&
		result.video.color_space === source.video.color_space &&
		(result.video.color_range ?? "tv") === (source.video.color_range ?? "tv") &&
		(!whole || result.video.nb_frames === source.video.nb_frames) &&
		near(result.video.duration, duration, whole ? 0.002 : 0.05) &&
		Boolean(result.audio) === Boolean(source.audio) &&
		(!source.audio ||
			(result.audio?.channels === source.audio.channels &&
				result.audio?.sample_rate === source.audio.sample_rate &&
				near(
					result.audio?.duration,
					whole ? source.audio.duration : duration,
					whole ? 0.002 : 0.05,
				)))
	);
}

export async function preparePreviewProxy(
	input: string,
	output: string,
	binaries: { ffmpeg: string; ffprobe: string },
	controller: AbortController,
	start = 0,
	quality: ProxyQuality = 720,
) {
	if (
		!Number.isSafeInteger(start) ||
		start < 0 ||
		start % PREVIEW_WINDOW_SECONDS !== 0 ||
		start >= MAX_PREVIEW_SOURCE_SECONDS ||
		(quality !== 720 && quality !== 540)
	)
		throw new Error("Invalid preview request");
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
	const source = proxyMedia(await probe(input), quality);
	if (!source) throw new Error("Unsupported preview source");
	const duration = Math.min(Number(source.video.duration) - start, PREVIEW_WINDOW_SECONDS);
	const segmented = Number(source.video.duration) > PREVIEW_WINDOW_SECONDS;
	const dir = path.dirname(output);
	const available = async () => {
		const { bavail, bsize } = await fs.statfs(dir);
		return bavail * bsize;
	};
	const limit = previewByteLimit(duration);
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
				...(start ? ["-ss", String(start)] : []),
				"-i",
				input,
				...(segmented ? ["-t", String(duration)] : []),
				"-map",
				"0:v:0",
				"-map",
				"0:a:0?",
				"-map_metadata",
				"-1",
				"-map_chapters",
				"-1",
				"-filter_threads",
				"1",
				"-vf",
				`scale=${source.size.width}:${source.size.height}:flags=fast_bilinear`,
				"-vsync",
				"0",
				// Keep VFR recording timestamps rather than rounding to nominal FPS.
				"-enc_time_base:v",
				"-1",
				"-c:v",
				"libx264",
				"-preset",
				"superfast",
				// Short-lived previews prioritize decoder latency over compression.
				// Avoid B-frame reorder buffers on playback and after every seek.
				"-tune",
				"fastdecode,zerolatency",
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
		// A partial window has no source-wide frame count to compare against.
		// Check every presentation timestamp, including reordered and VFR frames.
		if (segmented) {
			const timestamps = async (file: string, offset: number) => {
				const { stdout } = await run(
					binaries.ffprobe,
					[
						"-v",
						"error",
						...inputOptions,
						"-read_intervals",
						`${offset}%${offset + duration + 1}`,
						"-select_streams",
						"v:0",
						"-show_packets",
						"-show_entries",
						"packet=pts_time",
						"-of",
						"csv=p=0",
						file,
					],
					options,
				);
				return frameTimes(stdout, offset, duration);
			};
			const expected = await timestamps(input, start);
			const actual = await timestamps(output, 0);
			if (
				actual.length !== Number(result.find((s) => s.codec_type === "video")?.nb_frames) ||
				expected.length !== actual.length ||
				expected.some((pts, i) => !near(pts, actual[i]))
			) {
				throw new Error("Preview timing does not match original");
			}
		}
		const current = await fs.stat(input);
		if (
			original.size !== current.size ||
			original.mtimeMs !== current.mtimeMs ||
			original.ino !== current.ino ||
			original.dev !== current.dev ||
			(await fs.stat(output)).size > limit ||
			!matchesProxy(source, result, start)
		) {
			throw new Error("Preview does not match original");
		}
	} finally {
		clearInterval(monitor);
	}
}
