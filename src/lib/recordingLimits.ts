import { loadAppSetting } from "./appSettings";
import { MIN_FREE_BYTES_FOR_CAPTURE } from "./diskSpace";
export const recordingLimitsKey = "recordly.recordingLimits.v1";
// The next second grows both the streamed file and its final remux copy.
// This is advisory only. The independent disk guard owns the actual stop.
export function estimateCaptureSeconds(elapsed: number, bytes: number | null, free: number | null) {
	if (
		elapsed < 10 ||
		!bytes ||
		bytes < 0 ||
		free === null ||
		!Number.isFinite(bytes + elapsed + free)
	)
		return null;
	const rate = bytes / elapsed;
	return Math.max(
		0,
		Math.floor(
			(free - 1.05 * bytes - Math.max(MIN_FREE_BYTES_FOR_CAPTURE, rate * 10.25)) /
				(2.05 * rate),
		),
	);
}
export const durations = [0, 1, 5, 10, 15, 30, 45, 60, 90, 120, 180, 240, 360, 480] as const;
export const sizes = [0, 100, 250, 500, 1024, 2048, 4096, 8192] as const;
export type Limits = { minutes: number; mebibytes: number; splitMinutes: number };
export function normalizeLimits(value: unknown): Limits {
	const data = value as Partial<Limits> | null;
	return {
		minutes: durations.find((v) => v === data?.minutes) ?? 0,
		mebibytes: sizes.find((v) => v === data?.mebibytes) ?? 0,
		splitMinutes: durations.find((v) => v === data?.splitMinutes) ?? 0,
	};
}
export function loadRecordingLimits() {
	return normalizeLimits(loadAppSetting(recordingLimitsKey));
}
export function reachedLimit(limits: Limits, elapsed: number, bytes: number | null) {
	if (limits.minutes > 0 && elapsed >= limits.minutes * 60) return "duration";
	if (limits.mebibytes > 0 && bytes !== null && bytes >= limits.mebibytes * 1024 ** 2)
		return "size";
	return null;
}
