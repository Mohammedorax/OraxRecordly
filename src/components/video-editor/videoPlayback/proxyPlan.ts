export const PREVIEW_WINDOW_SECONDS = 120;
export const MAX_PREVIEW_SOURCE_SECONDS = 24 * 60 * 60;

export type ProxyQuality = 540 | 720;

/** Preserve exact sample geometry, including portrait and ultrawide clips.
 * YUV420 requires even dimensions. Avoid near-matches that distort overlays. */
export function proxySize(width: number, height: number, quality: ProxyQuality) {
	if (
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		width % 2 ||
		height % 2 ||
		Math.min(width, height) < 720 ||
		Math.max(width, height) > 8192 ||
		width * height > 8192 * 4320 ||
		Math.max(width, height) < 2048 ||
		(quality !== 540 && quality !== 720)
	)
		return null;
	let divisor = width;
	let other = height;
	while (other) [divisor, other] = [other, divisor % other];
	const x = width / divisor;
	const y = height / divisor;
	const step =
		2 *
		Math.floor(Math.min(quality / Math.min(x, y), (quality * 16) / (9 * Math.max(x, y))) / 2);
	if (Math.min(x, y) * step < 240) return null;
	return { width: x * step, height: y * step };
}

export function previewWindowStart(seconds: number) {
	return Number.isFinite(seconds)
		? Math.floor(Math.max(0, seconds) / PREVIEW_WINDOW_SECONDS) * PREVIEW_WINDOW_SECONDS
		: 0;
}
