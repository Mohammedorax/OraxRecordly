import type { AudioRegion } from "../../components/video-editor/types";

export interface NativeAudioOverlay {
	path: string;
	startMs: number;
	endMs: number;
	sourceStartMs: number;
	volume: number;
	fadeInMs?: number;
	fadeOutMs?: number;
}

export function isValidNativeAudioOverlay(overlay: NativeAudioOverlay, durationSec: number) {
	return (
		Number.isFinite(durationSec) &&
		durationSec > 0 &&
		typeof overlay?.path === "string" &&
		/\.(?:m4a|aac|wav|mp3|flac|ogg)$/i.test(overlay.path) &&
		[overlay.startMs, overlay.endMs, overlay.sourceStartMs].every(
			(n) => Number.isSafeInteger(n) && n >= 0,
		) &&
		overlay.endMs > overlay.startMs &&
		overlay.endMs <= durationSec * 1000 &&
		Number.isSafeInteger(overlay.sourceStartMs + overlay.endMs) &&
		Number.isFinite(overlay.volume) &&
		overlay.volume >= 0 &&
		overlay.volume <= 1 &&
		[overlay.fadeInMs, overlay.fadeOutMs].every(
			(n) => n === undefined || (Number.isFinite(n) && n >= 0),
		)
	);
}

export function getNativeAudioOverlay(
	region: AudioRegion,
	path: string | null,
	durationSec: number,
) {
	if (!region || region.volume === 0 || region.normalize) return undefined;

	if (!path) return undefined;
	const overlay = {
		path,
		startMs: region.startMs,
		endMs: region.endMs,
		sourceStartMs: region.sourceStartMs ?? 0,
		volume: region.volume,
		fadeInMs: region.fadeInMs,
		fadeOutMs: region.fadeOutMs,
	};
	return isValidNativeAudioOverlay(overlay, durationSec) ? overlay : undefined;
}

export const OVERLAY_REQUIRES_OFFLINE = "Native audio overlay requires offline mixing";
