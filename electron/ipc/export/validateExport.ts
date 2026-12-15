import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";
import { getFfmpegBinaryPath, getFfprobeBinaryPath } from "../ffmpeg/binary";

const run = promisify(execFile);
const limits = { ...HIDDEN_WINDOW_OPTIONS, timeout: 30_000, maxBuffer: 512 * 1024 };

/** Validate the produced media, not the extension typed into the save dialog. */
export async function validateExport(
	file: string,
	checkActive: () => void,
	expected?: { width: number; height: number; durationSec?: number; requireAudio?: boolean },
	signal?: AbortSignal,
) {
	checkActive();
	const { stdout } = await run(
		getFfprobeBinaryPath(),
		[
			"-v",
			"error",
			"-protocol_whitelist",
			"file",
			"-show_entries",
			"stream=codec_type,width,height,duration,codec_name:format=duration",
			"-of",
			"json",
			file,
		],
		{ ...limits, signal },
	);
	const data = JSON.parse(stdout);
	const video = data.streams?.find((s: { codec_type: string }) => s.codec_type === "video");
	if (!(video?.width > 0 && video.height > 0))
		throw new Error("Missing video or invalid export dimensions");
	const duration = Number(video.duration) || Number(data.format?.duration);
	if (expected) {
		if (video.width !== expected.width || video.height !== expected.height)
			throw new Error("Export dimensions differ from the requested size");
		if (expected.durationSec && Math.abs(duration - expected.durationSec) > 0.5)
			throw new Error("Export duration differs from the edited timeline");
		if (
			expected.requireAudio &&
			!data.streams.some((s: { codec_type: string }) => s.codec_type === "audio")
		)
			throw new Error("Missing required audio track");
	}
	// A single still GIF need not have duration metadata. GIFs lack a random-access
	// index, so seeking a long animation three times would decode it repeatedly.
	const gif = video.codec_name === "gif";
	if (!gif && !(duration > 0 && Number.isFinite(duration)))
		throw new Error("Invalid export duration");
	const times = !gif && duration > 1 ? [0, duration / 2, duration - 0.5] : [0];
	const binary = getFfmpegBinaryPath();
	for (const time of times) {
		checkActive();
		const frame = await run(
			binary,
			[
				"-nostdin",
				"-v",
				"error",
				"-xerror",
				"-threads",
				"2",
				"-protocol_whitelist",
				"file,pipe",
				...(time > 0 ? ["-ss", String(time)] : []),
				"-i",
				file,
				"-map",
				"0:v:0",
				"-frames:v",
				"1",
				"-vf",
				"scale=16:16",
				"-f",
				"framemd5",
				"-",
			],
			{ ...limits, signal },
		);
		if (!/^0,.*[a-f0-9]{32}\s*$/m.test(frame.stdout))
			throw new Error("Could not decode the exported video");
	}
}
