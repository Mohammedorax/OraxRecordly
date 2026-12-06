import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";
import { startExportHelper } from "../../mediaEngine";
import type {
	NativeStaticLayoutExportOptions,
	NativeStaticLayoutExportSession,
} from "./native-video";

const execFileAsync = promisify(execFile);

export function hasIdentityVideoLayout(options: NativeStaticLayoutExportOptions) {
	return (
		options.allowSourceVideoCopy === true &&
		options.contentWidth === options.width &&
		options.contentHeight === options.height &&
		options.offsetX === 0 &&
		options.offsetY === 0 &&
		options.sourceCropX == null &&
		options.sourceCropY == null &&
		options.sourceCropWidth == null &&
		options.sourceCropHeight == null &&
		!options.borderRadius &&
		!options.shadowIntensity &&
		!options.cursorTelemetry?.length &&
		!options.cursorTelemetryPath &&
		!options.zoomTelemetry?.length &&
		!options.zoomTelemetryPath &&
		!options.timelineSegments?.length &&
		!options.timelineMapPath
	);
}

interface SourceVideoStream {
	codec_name?: string;
	width?: number;
	height?: number;
	pix_fmt?: string;
	field_order?: string;
	profile?: string;
	tags?: { rotate?: string };
	color_transfer?: string;
	side_data_list?: unknown[];
	sample_aspect_ratio?: string;
	start_pts?: number;
	duration_ts?: number;
	time_base?: string;
	avg_frame_rate?: string;
	r_frame_rate?: string;
	nb_frames?: string;
	bit_rate?: string;
}

function rational(value?: string) {
	const [numerator, denominator] = (value ?? "").split("/").map(Number);
	return numerator / denominator;
}

export function getSourcePacketGrid(
	stream: SourceVideoStream,
	options: Pick<
		NativeStaticLayoutExportOptions,
		"width" | "height" | "frameRate" | "durationSec" | "bitrate"
	>,
) {
	const frameCount = Number(stream.nb_frames);
	const ticksPerFrame = 1 / (rational(stream.time_base) * options.frameRate);
	// Older bundled FFprobe versions omit field_order. Baseline H.264 only supports frame pictures.
	const progressive =
		stream.field_order === "progressive" ||
		(stream.field_order == null &&
			(stream.profile === "Baseline" || stream.profile === "Constrained Baseline"));
	if (
		stream.codec_name !== "h264" ||
		stream.pix_fmt !== "yuv420p" ||
		stream.width !== options.width ||
		stream.height !== options.height ||
		!progressive ||
		Number(stream.tags?.rotate ?? 0) !== 0 ||
		stream.sample_aspect_ratio !== "1:1" ||
		stream.side_data_list?.length ||
		![undefined, "bt709", "smpte170m"].includes(stream.color_transfer) ||
		stream.start_pts !== 0 ||
		rational(stream.r_frame_rate) !== options.frameRate ||
		rational(stream.avg_frame_rate) !== options.frameRate ||
		!(Number(stream.bit_rate) > 0 && Number(stream.bit_rate) <= options.bitrate) ||
		!Number.isSafeInteger(frameCount) ||
		frameCount < 1 ||
		frameCount > 8_000_000 ||
		Math.abs(frameCount / options.frameRate - options.durationSec) > 0.0005 ||
		!Number.isSafeInteger(ticksPerFrame) ||
		ticksPerFrame <= 0 ||
		stream.duration_ts !== frameCount * ticksPerFrame
	)
		return null;
	return { frameCount, ticksPerFrame };
}

/** B-frames may arrive out of presentation order. Every output frame still needs a unique PTS. */
export function createPacketGridValidator(grid: { frameCount: number; ticksPerFrame: number }) {
	const seen = new Uint8Array(Math.ceil(grid.frameCount / 8));
	let count = 0;
	return {
		add(line: string) {
			const match = /^(-?\d+),(\d+)$/.exec(line);
			if (!match || Number(match[2]) !== grid.ticksPerFrame) return false;
			const index = Number(match[1]) / grid.ticksPerFrame;
			if (!Number.isInteger(index) || index < 0 || index >= grid.frameCount) return false;
			const mask = 1 << (index % 8);
			if (seen[index >> 3] & mask) return false;
			seen[index >> 3] |= mask;
			count++;
			return true;
		},
		isComplete: () => count === grid.frameCount,
	};
}

export async function canCopySourcePackets(
	ffprobePath: string,
	options: NativeStaticLayoutExportOptions,
	session: NativeStaticLayoutExportSession,
): Promise<boolean> {
	if (!hasIdentityVideoLayout(options)) return false;
	try {
		const { stdout } = await execFileAsync(
			ffprobePath,
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-show_streams",
				"-show_format",
				"-of",
				"json",
				options.inputPath,
			],
			{ ...HIDDEN_WINDOW_OPTIONS, timeout: 10_000, maxBuffer: 128 * 1024 },
		);
		const probe = JSON.parse(stdout);
		if (
			!probe.format?.format_name?.split(",").includes("mp4") ||
			Number(probe.format.start_time) !== 0 ||
			!probe.streams?.[0] ||
			session.terminating
		)
			return false;
		const grid = getSourcePacketGrid(probe.streams[0], options);
		if (!grid) return false;
		const validator = createPacketGridValidator(grid);
		const child = startExportHelper(ffprobePath, [
			"-v",
			"error",
			"-select_streams",
			"v:0",
			"-show_entries",
			"packet=pts,duration",
			"-of",
			"csv=p=0",
			options.inputPath,
		]);
		session.currentProcess = child;
		child.stderr.resume();
		const closed = new Promise<boolean>((resolve) => {
			child.once("error", () => resolve(false));
			child.once("close", (code) => resolve(code === 0));
		});
		const timeout = setTimeout(() => child.kill(), 120_000);
		try {
			for await (const line of createInterface({
				input: child.stdout,
				crlfDelay: Infinity,
			})) {
				if (!validator.add(line)) return false;
			}
			return (await closed) && !session.terminating && validator.isComplete();
		} finally {
			clearTimeout(timeout);
			if (child.exitCode === null && child.signalCode === null) child.kill();
			await closed;
			if (session.currentProcess === child) session.currentProcess = null;
		}
	} catch {
		// Unknown metadata or an unavailable packet probe leaves the standard renderer in control.
		return false;
	}
}
