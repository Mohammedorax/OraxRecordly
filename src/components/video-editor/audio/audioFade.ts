import type { AudioRegion } from "../types";

export function getAudioFadeDurations(
	region: Pick<AudioRegion, "fadeInMs" | "fadeOutMs">,
	lengthMs: number,
) {
	const fadeIn = Math.min(lengthMs, Math.max(0, region.fadeInMs ?? 0));
	const fadeOut = Math.min(lengthMs, Math.max(0, region.fadeOutMs ?? 0));
	const scale = fadeIn + fadeOut > lengthMs ? lengthMs / (fadeIn + fadeOut) : 1;
	return { fadeIn: fadeIn * scale, fadeOut: fadeOut * scale };
}

export function getAudioFadeGain(
	elapsedMs: number,
	lengthMs: number,
	fadeIn: number,
	fadeOut: number,
) {
	const rising = fadeIn > 0 ? elapsedMs / fadeIn : 1;
	const falling = fadeOut > 0 ? (lengthMs - elapsedMs) / fadeOut : 1;
	return Math.max(0, Math.min(1, rising, falling));
}
