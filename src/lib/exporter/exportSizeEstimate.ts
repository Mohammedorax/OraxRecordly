import { getMp4ExportBitrate } from "./exportBitrate";
import type { ExportEncodingMode, ExportMp4FrameRate, ExportQuality } from "./types";

/** MP4 container/track overhead on top of the raw elementary-stream bitrate. */
const CONTAINER_OVERHEAD = 1.02;

/**
 * Estimated delivered size including one mixed AAC track by default. A
 * passthrough track, silent footage or variable rate control can change it.
 */
export function estimateMp4ExportSizeBytes(options: {
	width: number;
	height: number;
	frameRate: ExportMp4FrameRate;
	quality: ExportQuality;
	encodingMode: ExportEncodingMode;
	durationSec: number;
	audioBitrate?: number;
}): number {
	if (!Number.isFinite(options.durationSec) || options.durationSec <= 0) {
		return 0;
	}
	if (
		!Number.isFinite(options.width) ||
		!Number.isFinite(options.height) ||
		options.width <= 0 ||
		options.height <= 0
	) {
		return 0;
	}

	const bitrate = getMp4ExportBitrate({
		width: options.width,
		height: options.height,
		frameRate: options.frameRate,
		quality: options.quality,
		encodingMode: options.encodingMode,
	});

	const audio = options.audioBitrate ?? 128_000;
	const total = bitrate + (Number.isFinite(audio) && audio > 0 ? audio : 0);
	return Math.round((total / 8) * options.durationSec * CONTAINER_OVERHEAD);
}

const SIZE_UNITS = ["B", "KB", "MB", "GB"] as const;

export function formatEstimatedExportSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) {
		return "";
	}

	let value = bytes;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < SIZE_UNITS.length - 1) {
		value /= 1024;
		unitIndex += 1;
	}

	const rounded =
		value >= 100 || unitIndex === 0 ? Math.round(value) : Math.round(value * 10) / 10;
	return `${rounded} ${SIZE_UNITS[unitIndex]}`;
}
