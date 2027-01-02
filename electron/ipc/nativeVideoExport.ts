import { availableParallelism } from "node:os";
import {
	getShadowFilterPadding,
	VIDEO_SHADOW_LAYER_PROFILES,
} from "../../src/lib/exporter/shadowProfile";
import { getSquirclePathPoints } from "../../src/lib/geometry/squircle";
import { hasLargePreview, limitExportDecode } from "../exportScheduling";
import { ATEMPO_FILTER_EPSILON, buildAtempoFilters } from "./ffmpeg/filters";

const NATIVE_EXPORT_INPUT_BYTES_PER_PIXEL = 4;
const MIN_EDITED_TRACK_TEMPO_SPEED = 0.5;
const MAX_EDITED_TRACK_TEMPO_SPEED = 2;

export const FFMPEG_BT709_VIDEO_COLOR_ARGS = [
	"-colorspace",
	"bt709",
	"-color_primaries",
	"bt709",
	"-color_trc",
	"bt709",
	"-color_range",
	"tv",
] as const;

function inputMatrix(config: NativeStaticLayoutExportArgsConfig) {
	return config.untaggedHdYuv ? ":in_color_matrix=bt709" : "";
}

const FFMPEG_AUTO_TO_VIDEO_RANGE_FILTER =
	"scale=in_range=auto:out_range=tv:out_color_matrix=bt709:sws_dither=bayer";
const FFMPEG_AUTO_TO_FULL_RANGE_FILTER = "scale=in_range=auto:out_range=full";
const FFMPEG_FULL_TO_VIDEO_RANGE_FILTER =
	"scale=in_range=full:out_range=tv:out_color_matrix=bt709:sws_dither=bayer";

export type NativeExportEncodingMode = "fast" | "balanced" | "quality";

export type NativeVideoExportAudioMode = "none" | "copy-source" | "trim-source" | "edited-track";
export type NativeVideoExportEditedTrackStrategy =
	| "filtergraph-fast-path"
	| "offline-render-fallback";

export interface NativeVideoExportStartOptions {
	width: number;
	height: number;
	frameRate: number;
	bitrate: number;
	encodingMode: NativeExportEncodingMode;
	inputMode?: "rawvideo" | "h264-stream";
}

export interface NativeVideoExportAudioSegment {
	startMs: number;
	endMs: number;
}

export interface NativeVideoExportEditedTrackSegment extends NativeVideoExportAudioSegment {
	speed: number;
}

export interface NativeVideoExportFinishOptions {
	audioMode?: NativeVideoExportAudioMode;
	audioSourcePath?: string | null;
	audioSourceCodec?: string | null;
	audioSourceSampleRate?: number;
	outputDurationSec?: number;
	trimSegments?: NativeVideoExportAudioSegment[];
	editedTrackStrategy?: NativeVideoExportEditedTrackStrategy;
	editedTrackSegments?: NativeVideoExportEditedTrackSegment[];
	editedAudioData?: ArrayBuffer;
	editedAudioMimeType?: string | null;
}

export interface NativeVideoAudioMuxMetrics {
	tempVideoWriteMs?: number;
	tempEditedAudioWriteMs?: number;
	ffmpegExecMs?: number;
	muxedVideoReadMs?: number;
	tempVideoBytes?: number;
	tempEditedAudioBytes?: number;
	muxedVideoBytes?: number;
}

export type NativeStaticLayoutBackend =
	| "intel-qsv"
	| "cuda-overlay"
	| "cuda-scale-cpu-pad"
	| "cpu-scale-pad"
	| "cpu-static-composite"
	| "cuda-static-composite"
	| "nvidia-cuda-compositor"
	| "windows-d3d11-compositor";

export interface NativeStaticLayoutExportArgsConfig {
	sourceBitrate?: number;
	initialDecodeLoad?: number;
	untaggedHdYuv?: boolean;
	inputPath: string;
	outputPath: string;
	width: number;
	height: number;
	frameRate: number;
	bitrate: number;
	encodingMode: NativeExportEncodingMode;
	contentWidth: number;
	contentHeight: number;
	offsetX: number;
	offsetY: number;
	sourceCropX?: number;
	sourceCropY?: number;
	sourceCropWidth?: number;
	sourceCropHeight?: number;
	backgroundColor: string;
	backgroundImagePath?: string | null;
	backgroundBlurPx?: number;
	staticBackgroundPath?: string | null;
	maskPath?: string | null;
	borderRadius?: number;
	shadowIntensity?: number;
	startSec?: number;
	durationSec?: number;
}

export interface NativeStaticLayoutChunk {
	index: number;
	startSec: number;
	durationSec: number;
}

export function getNativeVideoInputByteSize(width: number, height: number): number {
	return width * height * NATIVE_EXPORT_INPUT_BYTES_PER_PIXEL;
}

export function parseAvailableFfmpegEncoders(stdout: string): Set<string> {
	const encoders = new Set<string>();

	for (const line of stdout.split(/\r?\n/)) {
		const match = line.match(/^\s*[A-Z.]{6}\s+([a-z0-9_]+)/i);
		if (match?.[1]) {
			encoders.add(match[1]);
		}
	}

	return encoders;
}

export function getPreferredNativeVideoEncoders(platform: NodeJS.Platform): string[] {
	switch (platform) {
		case "darwin":
			return ["h264_videotoolbox", "libx264"];
		case "win32":
			return ["h264_nvenc", "h264_qsv", "h264_amf", "h264_mf", "libx264"];
		case "linux":
			return ["h264_nvenc", "h264_qsv", "libx264"];
		default:
			return ["libx264"];
	}
}

// Avoid allocating a full CPU-sized pool at each stage of the same job.
// Keep the codec preset, rate control and every source frame intact.
export function softwareExportThreads(cores = availableParallelism(), playing = hasLargePreview()) {
	// Leave room for decoding, the compositor and interactive work during 4K
	// playback. Re-evaluate at each chunk boundary, never restart a live codec.
	const encode = Math.max(1, Math.min(16, Math.floor(playing ? cores / 2 : cores)));
	return { encode, decode: Math.min(4, encode), filters: Math.min(2, encode) };
}

function staticLayoutThreads(config: NativeStaticLayoutExportArgsConfig) {
	const budget = softwareExportThreads();
	// Limit buffered 4K decoder surfaces independently of encoder parallelism.
	if (config.width * config.height >= 3840 * 2160) {
		budget.decode = Math.min(limitExportDecode() ? 1 : 2, budget.decode);
	}
	return budget;
}

function staticSoftwareEncoderArgs(config: NativeStaticLayoutExportArgsConfig) {
	const args = [
		"-threads:v",
		String(softwareExportThreads().encode),
		...getLibx264ModeArgs(config.encodingMode),
	];
	// Bound the threaded input queue during overlap, not the rate-control
	// lookahead. Keep the preset, CRF and encoder worker count unchanged.
	if (hasLargePreview() && config.width * config.height >= 3840 * 2160) {
		args.push("-x264-params", "sync-lookahead=1");
	}
	return args;
}

function getLibx264ModeArgs(encodingMode: NativeExportEncodingMode): string[] {
	switch (encodingMode) {
		case "fast":
			return ["-preset", "veryfast", "-crf", "25"];
		case "quality":
			return ["-preset", "slow", "-crf", "19"];
		case "balanced":
		default:
			return ["-preset", "medium", "-crf", "22"];
	}
}

function getBitrateArgs(bitrate: number, cappedQuality = false): string[] {
	const effectiveBitrate = Math.max(1_500_000, Math.round(bitrate));
	const maxRate = Math.max(effectiveBitrate, Math.round(effectiveBitrate * 1.2));
	const bufferSize = Math.max(maxRate * 2, effectiveBitrate * 2);

	return [
		...(cappedQuality ? [] : ["-b:v", String(effectiveBitrate)]),
		"-maxrate",
		String(maxRate),
		"-bufsize",
		String(bufferSize),
	];
}

function getNvencStaticLayoutModeArgs(encodingMode: NativeExportEncodingMode): string[] {
	const lowLatencyRateControlArgs = [
		"-rc",
		"vbr",
		"-multipass",
		"disabled",
		"-rc-lookahead",
		"0",
		"-surfaces",
		"32",
	];
	switch (encodingMode) {
		case "quality":
			return ["-preset", "p1", "-tune", "hq", ...lowLatencyRateControlArgs];
		case "balanced":
			return ["-preset", "p1", "-tune", "ll", ...lowLatencyRateControlArgs];
		case "fast":
		default:
			return ["-preset", "p1", "-tune", "ull", ...lowLatencyRateControlArgs];
	}
}

function formatFfmpegColor(value: string): string {
	const trimmed = value.trim();
	const hex = trimmed.match(/^#?([0-9a-f]{6})$/i)?.[1];
	return hex ? `0x${hex.toLowerCase()}` : "0x101010";
}

function clampUnitInterval(value: number): number {
	if (!Number.isFinite(value)) {
		return 0;
	}

	return Math.min(1, Math.max(0, value));
}

function formatFfmpegNumber(value: number): string {
	return Number.isInteger(value)
		? String(value)
		: value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

// Evaluate each polygon edge once per sample row. Pairing sorted crossings
// preserves the original even-odd test, including sloped edges between corners.
function addMaskSampleRow(y: number, points: Array<{ x: number; y: number }>, changes: Int8Array) {
	const crossings: number[] = [];
	let previous = points[points.length - 1];
	for (const current of points) {
		if (current.y > y !== previous.y > y) {
			crossings.push(
				((previous.x - current.x) * (y - current.y)) / (previous.y - current.y) + current.x,
			);
		}
		previous = current;
	}
	crossings.sort((a, b) => a - b);
	for (let i = 0; i < crossings.length; i += 2) {
		// A sample x + offset belongs to [left, right). Record the first
		// included and first excluded pixel for each horizontal offset.
		for (const offset of [0.25, 0.75]) {
			const start = Math.ceil(crossings[i] - offset);
			const end = Math.ceil(crossings[i + 1] - offset);
			changes[start]++;
			changes[end]--;
		}
	}
}

export function createNativeSquircleMaskPgmBuffer(
	width: number,
	height: number,
	radius: number,
): Buffer {
	const safeWidth = Math.max(1, Math.round(width));
	const safeHeight = Math.max(1, Math.round(height));
	const clampedRadius = Math.min(Math.max(0, radius), Math.min(safeWidth, safeHeight) / 2);
	const header = Buffer.from(`P5\n${safeWidth} ${safeHeight}\n255\n`, "ascii");
	const pixels = Buffer.alloc(safeWidth * safeHeight, 255);

	if (clampedRadius <= 0.5) {
		return Buffer.concat([header, pixels]);
	}

	const points = getSquirclePathPoints({
		x: 0,
		y: 0,
		width: safeWidth,
		height: safeHeight,
		radius: clampedRadius,
	});
	const changes = new Int8Array(safeWidth + 1);
	for (let y = 0; y < safeHeight; y++) {
		changes.fill(0);
		addMaskSampleRow(y + 0.25, points, changes);
		addMaskSampleRow(y + 0.75, points, changes);
		let covered = 0;
		for (let x = 0; x < safeWidth; x++) {
			covered += changes[x];
			pixels[y * safeWidth + x] = Math.round((covered / 4) * 255);
		}
	}

	return Buffer.concat([header, pixels]);
}

function pushFfmpegTimeSliceArgs(
	args: string[],
	startSec: number | undefined,
	durationSec: number | undefined,
) {
	if (Number.isFinite(startSec) && (startSec ?? 0) > 0) {
		args.push("-ss", formatFfmpegSeconds((startSec ?? 0) * 1000));
	}

	if (Number.isFinite(durationSec) && (durationSec ?? 0) > 0) {
		args.push("-t", formatFfmpegSeconds((durationSec ?? 0) * 1000));
	}
}

export function buildNativeVideoExportArgs(
	encoder: string,
	options: NativeVideoExportStartOptions,
	outputPath: string,
): string[] {
	const args = [
		"-y",
		"-hide_banner",
		"-loglevel",
		"error",
		"-f",
		"rawvideo",
		"-pix_fmt",
		"rgba",
		"-s:v",
		`${options.width}x${options.height}`,
		"-framerate",
		String(options.frameRate),
		"-i",
		"pipe:0",
		"-vf",
		`vflip,${FFMPEG_FULL_TO_VIDEO_RANGE_FILTER}`,
		"-an",
		"-c:v",
		encoder,
		"-g",
		String(Math.max(1, Math.round(options.frameRate * 5))),
		...getBitrateArgs(options.bitrate, encoder === "libx264"),
	];

	if (encoder === "libx264") {
		args.push(
			"-threads:v",
			String(softwareExportThreads().encode),
			...getLibx264ModeArgs(options.encodingMode),
		);
	}

	args.push(
		"-pix_fmt",
		"yuv420p",
		...FFMPEG_BT709_VIDEO_COLOR_ARGS,
		"-movflags",
		"+faststart",
		outputPath,
	);
	return args;
}

export function buildNativeCudaOverlayStaticLayoutArgs(
	config: NativeStaticLayoutExportArgsConfig,
): string[] {
	const backgroundColor = formatFfmpegColor(config.backgroundColor);
	const durationSec = formatFfmpegSeconds(Math.max(0.001, config.durationSec ?? 1) * 1000);
	const args = ["-y", "-hide_banner", "-loglevel", "error"];
	pushFfmpegTimeSliceArgs(args, config.startSec, config.durationSec);
	args.push(
		"-hwaccel",
		"cuda",
		"-hwaccel_output_format",
		"cuda",
		"-i",
		config.inputPath,
		"-filter_complex",
		`color=c=${backgroundColor}:s=${config.width}x${config.height}:r=${config.frameRate}:d=${durationSec},format=nv12,setrange=limited,hwupload_cuda[bg];[0:v]scale_cuda=w=${config.contentWidth}:h=${config.contentHeight}:format=nv12:passthrough=0,hwdownload,format=nv12,${FFMPEG_AUTO_TO_VIDEO_RANGE_FILTER}${inputMatrix(config)},fps=${config.frameRate},hwupload_cuda[fg];[bg][fg]overlay_cuda=${config.offsetX}:${config.offsetY}:shortest=0:repeatlast=1:eof_action=repeat,trim=duration=${durationSec},setpts=PTS-STARTPTS[out]`,
		"-map",
		"[out]",
		"-an",
		"-r",
		String(config.frameRate),
		"-c:v",
		"h264_nvenc",
		...getNvencStaticLayoutModeArgs(config.encodingMode),
		...getBitrateArgs(config.bitrate),
		...FFMPEG_BT709_VIDEO_COLOR_ARGS,
		"-movflags",
		"+faststart",
		config.outputPath,
	);
	return args;
}

type LayoutEncoder = "cuda" | "cpu" | "qsv";

function previewInputFps(load?: number) {
	if (load !== undefined && load >= 85) return 18;
	if (limitExportDecode() || (load !== undefined && load >= 70)) return 24;
	if (load === undefined) return 36;
	if (load > 60) return 39;
	return load >= 45 ? 40 : 42;
}

function configureQuickSync(args: string[], config: NativeStaticLayoutExportArgsConfig) {
	// Require a hardware implementation. Keep source decoding off the GPU
	// so it doesn't compete with Chromium for decoder surfaces.
	args.push("-init_hw_device", "qsv=hw:hw,child_device_type=d3d11va");
	if (hasLargePreview() && config.durationSec && config.durationSec <= 300) {
		// Pace input only. Never change output timestamps or drop frames.
		const fps = previewInputFps(config.initialDecodeLoad);
		// Avoid an initial burst of UHD frames while the preview is active.
		args.push(
			"-readrate",
			String(Math.min(1, fps / config.frameRate)),
			"-readrate_initial_burst",
			"0",
		);
		return fps < config.frameRate;
	}
	return false;
}

function layoutEncoderArgs(config: NativeStaticLayoutExportArgsConfig, backend: LayoutEncoder) {
	if (backend === "qsv") {
		const preset = { fast: "fast", balanced: "medium", quality: "slow" }[config.encodingMode];
		const rate = getBitrateArgs(config.bitrate);
		const source = config.sourceBitrate;
		const adaptive: string[] = [];
		// Preserve peak VBV headroom for complex scenes. Don't infer a smaller
		// budget from a proxy, a composed background or an unknown source.
		if (
			source &&
			Number.isFinite(source) &&
			source > 0 &&
			!config.staticBackgroundPath &&
			config.encodingMode !== "quality"
		) {
			const floor = config.width * config.height * config.frameRate * 0.08;
			const target = Math.max(1_500_000, floor, source * 1.6);
			rate[1] = String(Math.min(Number(rate[1]), Math.round(target)));
			// Source density is only a coarse gate. QSV makes the actual local
			// quantization and scene-cut decisions without a second analysis pass.
			if (config.encodingMode === "balanced" && source * 1.6 >= floor) {
				adaptive.push("-mbbrc", "1", "-adaptive_i", "1", "-adaptive_b", "1");
			}
		}
		return [
			"-c:v",
			"h264_qsv",
			"-preset",
			preset,
			"-async_depth",
			"2",
			...adaptive,
			...rate,
			"-pix_fmt",
			"nv12",
		];
	}
	return [
		"-c:v",
		backend === "cuda" ? "h264_nvenc" : "libx264",
		...(backend === "cuda"
			? getNvencStaticLayoutModeArgs(config.encodingMode)
			: staticSoftwareEncoderArgs(config)),
		...getBitrateArgs(config.bitrate, backend === "cpu"),
		"-pix_fmt",
		"yuv420p",
	];
}

export function buildNativeScalePadStaticLayoutArgs(
	config: NativeStaticLayoutExportArgsConfig,
	backend: LayoutEncoder = "cuda",
): string[] {
	const backgroundColor = formatFfmpegColor(config.backgroundColor);
	const args = ["-y", "-hide_banner", "-loglevel", "error"];
	pushFfmpegTimeSliceArgs(args, config.startSec, config.durationSec);
	if (backend === "cuda") args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
	else {
		const paced = backend === "qsv" && configureQuickSync(args, config);
		const budget = staticLayoutThreads(config);
		// A paced input needs fewer decoded frames queued ahead of QSV.
		if (paced && config.frameRate >= 42) budget.decode = 1;
		args.push("-filter_threads", String(budget.filters), "-threads:v", String(budget.decode));
	}
	const scale =
		backend === "cuda"
			? `scale_cuda=w=${config.contentWidth}:h=${config.contentHeight}:format=nv12:passthrough=0,hwdownload,format=nv12,${FFMPEG_AUTO_TO_VIDEO_RANGE_FILTER}${inputMatrix(config)}`
			: `scale=w=${config.contentWidth}:h=${config.contentHeight}${inputMatrix(config)}:in_range=auto:out_range=tv:out_color_matrix=bt709:sws_dither=bayer`;
	const duration = config.durationSec && formatFfmpegSeconds(config.durationSec * 1000);
	// Avoid requesting a writable copy of a complete frame just to add
	// zero border pixels. Keep scaling, color conversion and timing intact.
	const fillsFrame =
		backend !== "cuda" &&
		config.contentWidth === config.width &&
		config.contentHeight === config.height &&
		config.offsetX === 0 &&
		config.offsetY === 0;
	const pad = fillsFrame
		? ""
		: `,pad=w=${config.width}:h=${config.height}:x=${config.offsetX}:y=${config.offsetY}:color=${backgroundColor}`;
	const tail =
		backend !== "cuda" && duration
			? `,tpad=stop_mode=clone:stop_duration=${duration},trim=duration=${duration}`
			: "";
	args.push(
		"-i",
		config.inputPath,
		"-vf",
		`${scale},fps=${config.frameRate}${pad}${tail}`,
		"-map",
		"0:v:0",
		"-an",
		"-r",
		String(config.frameRate),
		...layoutEncoderArgs(config, backend),
		...FFMPEG_BT709_VIDEO_COLOR_ARGS,
		"-movflags",
		"+faststart",
		config.outputPath,
	);
	return args;
}

export function buildNativeStaticBackgroundRenderArgs(
	config: NativeStaticLayoutExportArgsConfig,
): string[] {
	const backgroundColor = formatFfmpegColor(config.backgroundColor);
	const backgroundBlurPx = Math.max(0, config.backgroundBlurPx ?? 0);
	const args = ["-y", "-hide_banner", "-loglevel", "error"];
	if (config.backgroundImagePath) {
		args.push("-i", config.backgroundImagePath);
	} else {
		args.push(
			"-f",
			"lavfi",
			"-i",
			`color=c=${backgroundColor}:s=${config.width}x${config.height}:d=1`,
		);
	}

	const shadowStrength = clampUnitInterval(config.shadowIntensity ?? 0);
	const shadowLayers =
		shadowStrength > 0 && config.maskPath
			? VIDEO_SHADOW_LAYER_PROFILES.map((layer) => ({
					offsetY: layer.offsetScale * shadowStrength,
					alpha: clampUnitInterval(layer.alphaScale * shadowStrength),
					blur: Math.max(0, layer.blurScale * shadowStrength),
				})).filter((layer) => layer.alpha > 0)
			: [];

	if (shadowLayers.length > 0 && config.maskPath) {
		args.push("-i", config.maskPath);
	}

	const filterParts = [
		config.backgroundImagePath
			? `[0:v]scale=w=${config.width}:h=${config.height}:force_original_aspect_ratio=increase,crop=w=${config.width}:h=${config.height},setsar=1,format=rgba[bg0]`
			: "[0:v]format=rgba[bg0]",
	];
	let currentBackgroundLabel = "bg0";
	if (backgroundBlurPx > 0 && config.backgroundImagePath) {
		filterParts.push(
			`[${currentBackgroundLabel}]gblur=sigma=${formatFfmpegNumber(
				Math.min(96, backgroundBlurPx),
			)}:steps=2[bg_blur]`,
		);
		currentBackgroundLabel = "bg_blur";
	}

	if (shadowLayers.length > 0) {
		filterParts.push(
			`[1:v]format=gray,split=${shadowLayers.length}${shadowLayers
				.map((_, index) => `[shadow_mask_source_${index}]`)
				.join("")}`,
		);
	}

	shadowLayers.forEach((layer, index) => {
		const padding = getShadowFilterPadding(layer.blur, layer.offsetY);
		const paddedWidth = config.contentWidth + padding * 2;
		const paddedHeight = config.contentHeight + padding * 2;
		const positionedMaskLabel = `shadow_mask_positioned_${index}`;
		const shadowMaskLabel = `shadow_mask_${index}`;
		const shadowColorLabel = `shadow_color_${index}`;
		const shadowLabel = `shadow_${index}`;
		const nextBackgroundLabel = `bg${index + 1}`;
		const blurFilter =
			layer.blur > 0 ? `,gblur=sigma=${formatFfmpegNumber(layer.blur)}:steps=2` : "";

		filterParts.push(
			`[shadow_mask_source_${index}]lut=y=val*${formatFfmpegNumber(
				layer.alpha,
			)},pad=w=${paddedWidth}:h=${paddedHeight}:x=${padding}:y=${Math.round(
				padding + layer.offsetY,
			)}:color=black${blurFilter}[${positionedMaskLabel}]`,
			`[${positionedMaskLabel}]format=gray[${shadowMaskLabel}]`,
			`color=c=black:s=${paddedWidth}x${paddedHeight}:d=1,format=rgba[${shadowColorLabel}]`,
			`[${shadowColorLabel}][${shadowMaskLabel}]alphamerge[${shadowLabel}]`,
			`[${currentBackgroundLabel}][${shadowLabel}]overlay=x=${
				config.offsetX - padding
			}:y=${config.offsetY - padding}:format=auto[${nextBackgroundLabel}]`,
		);
		currentBackgroundLabel = nextBackgroundLabel;
	});

	filterParts.push(`[${currentBackgroundLabel}]format=rgba[out]`);
	args.push(
		"-filter_complex",
		filterParts.join(";"),
		"-map",
		"[out]",
		"-frames:v",
		"1",
		config.outputPath,
	);
	return args;
}

export function buildNativePrecompositedStaticLayoutArgs(
	config: NativeStaticLayoutExportArgsConfig,
	backend: LayoutEncoder = "cuda",
): string[] {
	if (!config.staticBackgroundPath) {
		throw new Error("Native precomposited static layout requires a static background path");
	}

	const durationSec = formatFfmpegSeconds(Math.max(0.001, config.durationSec ?? 1) * 1000);
	const useMask = Boolean(config.maskPath && (config.borderRadius ?? 0) > 0.5);
	const args = ["-y", "-hide_banner", "-loglevel", "error"];
	pushFfmpegTimeSliceArgs(args, config.startSec, config.durationSec);
	if (backend === "cuda") args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
	else {
		if (backend === "qsv") configureQuickSync(args, config);
		const budget = staticLayoutThreads(config);
		args.push(
			"-filter_complex_threads",
			String(budget.filters),
			"-threads:v",
			String(budget.decode),
		);
	}
	args.push(
		"-i",
		config.inputPath,
		"-loop",
		"1",
		"-framerate",
		String(config.frameRate),
		"-t",
		durationSec,
		"-i",
		config.staticBackgroundPath,
	);

	if (useMask && config.maskPath) {
		args.push(
			"-loop",
			"1",
			"-framerate",
			String(config.frameRate),
			"-t",
			durationSec,
			"-i",
			config.maskPath,
		);
	}

	// Match the browser's linear sampling for ordinary previews while keeping
	// bicubic detail in quality mode. Interpolate chroma at full RGB resolution.
	const interpolation = config.encodingMode === "quality" ? "bicubic" : "bilinear";
	const scale =
		backend === "cuda"
			? `scale_cuda=w=${config.contentWidth}:h=${config.contentHeight}:format=nv12:passthrough=0,hwdownload,format=nv12,${FFMPEG_AUTO_TO_FULL_RANGE_FILTER}${inputMatrix(config)}`
			: `scale=w=${config.contentWidth}:h=${config.contentHeight}${inputMatrix(config)}:in_range=auto:out_range=full:flags=${interpolation}+accurate_rnd+full_chroma_int`;
	const foregroundFilter = `[0:v]${scale},fps=${config.frameRate},format=rgba[fgbase]`;
	const maskFilter = useMask ? ";[2:v]format=gray[mask];[fgbase][mask]alphamerge[fg]" : "";
	const foregroundLabel = useMask ? "fg" : "fgbase";
	const filterComplex = `${foregroundFilter}${maskFilter};[1:v]format=rgba[bg];[bg][${foregroundLabel}]overlay=x=${config.offsetX}:y=${config.offsetY}:format=auto,trim=duration=${durationSec},setpts=PTS-STARTPTS,${FFMPEG_FULL_TO_VIDEO_RANGE_FILTER},format=yuv420p[out]`;

	args.push(
		"-filter_complex",
		filterComplex,
		"-map",
		"[out]",
		"-an",
		"-r",
		String(config.frameRate),
		...layoutEncoderArgs(config, backend),
		...FFMPEG_BT709_VIDEO_COLOR_ARGS,
		"-movflags",
		"+faststart",
		config.outputPath,
	);
	return args;
}

export function buildNativeConcatArgs(config: { listPath: string; outputPath: string }): string[] {
	return [
		"-y",
		"-hide_banner",
		"-loglevel",
		"error",
		"-f",
		"concat",
		"-safe",
		"0",
		"-i",
		config.listPath,
		"-c",
		"copy",
		"-movflags",
		"+faststart",
		config.outputPath,
	];
}

export function buildNativeStaticLayoutChunks(
	durationSec: number,
	chunkDurationSec: number,
): NativeStaticLayoutChunk[] {
	if (!Number.isFinite(durationSec) || durationSec <= 0) {
		return [];
	}

	const safeChunkDuration = Math.max(1, Math.min(300, Math.floor(chunkDurationSec)));
	const chunks: NativeStaticLayoutChunk[] = [];
	for (
		let startSec = 0, index = 0;
		startSec < durationSec;
		startSec += safeChunkDuration, index++
	) {
		chunks.push({
			index,
			startSec,
			durationSec: Math.min(safeChunkDuration, durationSec - startSec),
		});
	}

	return chunks;
}

export function isNativeCudaCompositorUnavailable(stderr: string): boolean {
	if (
		/no space left on device|permission denied|invalid data found when processing input/i.test(
			stderr,
		)
	) {
		return false;
	}
	return /cuda|nvenc|hwaccel|hardware device|no device available|unrecognized option ['"](?:rc|rc-lookahead|surfaces)['"]/i.test(
		stderr,
	);
}

export function isNativeCudaOutOfMemory(stderr: string): boolean {
	return /CUDA_ERROR_OUT_OF_MEMORY|cuMemAlloc.+out of memory/i.test(stderr);
}

function formatFfmpegSeconds(milliseconds: number): string {
	return (milliseconds / 1000).toFixed(3);
}

export function buildTrimmedSourceAudioFilter(
	segments: NativeVideoExportAudioSegment[],
): string | null {
	if (segments.length === 0) {
		return null;
	}

	const filterParts: string[] = [];
	const segmentLabels: string[] = [];

	segments.forEach((segment, index) => {
		const label = `trimmed_audio_${index}`;
		filterParts.push(
			`[1:a]atrim=start=${formatFfmpegSeconds(segment.startMs)}:end=${formatFfmpegSeconds(segment.endMs)},asetpts=PTS-STARTPTS[${label}]`,
		);
		segmentLabels.push(`[${label}]`);
	});

	if (segmentLabels.length === 1) {
		filterParts.push(`${segmentLabels[0]}anull[aout]`);
	} else {
		filterParts.push(`${segmentLabels.join("")}concat=n=${segmentLabels.length}:v=0:a=1[aout]`);
	}

	return filterParts.join(";");
}

export function buildEditedTrackSourceAudioFilter(
	segments: NativeVideoExportEditedTrackSegment[],
	sourceSampleRate: number,
): string | null {
	if (segments.length === 0 || !Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) {
		return null;
	}

	const normalizedSourceSampleRate = Math.round(sourceSampleRate);
	if (normalizedSourceSampleRate < 1) {
		return null;
	}

	const filterParts: string[] = [];
	const segmentLabels: string[] = [];
	let hasInvalidSegment = false;

	segments.forEach((segment, index) => {
		if (
			!Number.isFinite(segment.startMs) ||
			!Number.isFinite(segment.endMs) ||
			segment.startMs < 0 ||
			segment.endMs < 0
		) {
			hasInvalidSegment = true;
			return;
		}

		if (segment.endMs - segment.startMs <= 0.5) {
			hasInvalidSegment = true;
			return;
		}

		const label = `edited_audio_${index}`;
		const speed = segment.speed;
		if (
			!Number.isFinite(speed) ||
			speed < MIN_EDITED_TRACK_TEMPO_SPEED ||
			speed > MAX_EDITED_TRACK_TEMPO_SPEED
		) {
			hasInvalidSegment = true;
			return;
		}

		const segmentFilter = [
			`[1:a]atrim=start=${formatFfmpegSeconds(segment.startMs)}:end=${formatFfmpegSeconds(segment.endMs)}`,
			"asetpts=PTS-STARTPTS",
		];

		const tempoFilters = buildAtempoFilters(speed);
		if (tempoFilters.length > 0) {
			segmentFilter.push(...tempoFilters);
		} else if (Math.abs(speed - 1) > ATEMPO_FILTER_EPSILON) {
			hasInvalidSegment = true;
			return;
		}

		filterParts.push(`${segmentFilter.join(",")}[${label}]`);
		segmentLabels.push(`[${label}]`);
	});

	if (hasInvalidSegment || segmentLabels.length === 0) {
		return null;
	}

	if (segmentLabels.length === 1) {
		filterParts.push(`${segmentLabels[0]}anull[aout]`);
	} else {
		filterParts.push(`${segmentLabels.join("")}concat=n=${segmentLabels.length}:v=0:a=1[aout]`);
	}

	return filterParts.join(";");
}

/**
 * Builds FFmpeg arguments for a zero-copy H.264 stream export.
 * FFmpeg receives a pre-encoded Annex B H.264 stream on stdin (produced by the
 * browser's hardware VideoEncoder) and copies it straight into an MP4 container
 * — no re-encoding step, no raw pixel IPC traffic.
 */
export function buildNativeH264StreamExportArgs(config: {
	frameRate: number;
	outputPath: string;
}): string[] {
	return [
		"-y",
		"-hide_banner",
		"-loglevel",
		"error",
		// Input 0: pre-encoded H.264 Annex B stream from browser VideoEncoder via stdin
		"-f",
		"h264",
		"-r",
		String(config.frameRate),
		"-i",
		"pipe:0",
		"-an", // audio handled separately by muxNativeVideoExportAudio
		"-c:v",
		"copy",
		// Annex B can omit VUI colour information. Match the WebCodecs MP4
		// fallback without re-encoding or rewriting the encoder's bitstream.
		...FFMPEG_BT709_VIDEO_COLOR_ARGS,
		"-movflags",
		"+faststart+write_colr",
		config.outputPath,
	];
}

export function getEditedAudioExtension(mimeType?: string | null): string {
	if (!mimeType) {
		return ".webm";
	}

	if (mimeType.includes("wav")) {
		return ".wav";
	}

	if (mimeType.includes("mp4") || mimeType.includes("m4a")) {
		return ".m4a";
	}

	if (mimeType.includes("ogg")) {
		return ".ogg";
	}

	return ".webm";
}
