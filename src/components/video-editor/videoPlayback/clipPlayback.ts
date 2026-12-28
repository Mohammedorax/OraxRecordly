import { enablePitchPreservingPlayback } from "@/lib/mediaTiming";
import {
	type ClipRegion,
	getClipSourceStartMs,
	getTimelineDurationMs,
	sortClipRegions,
} from "../types";
import { PreviewRecovery } from "./previewRecovery";

/** The playhead may stop at the timeline end; that is not a black gap. */
export function findPreviewClipAtTimelineTime(
	timeMs: number,
	clips: ClipRegion[],
): ClipRegion | null {
	return findSortedClip(timeMs, sortClipRegions(clips));
}

function findSortedClip(timeMs: number, clips: ClipRegion[]) {
	const active = clips.find((clip) => timeMs >= clip.startMs && timeMs < clip.endMs);
	if (active) return active;
	const last = clips[clips.length - 1];
	return last && Math.abs(timeMs - last.endMs) < 1e-7 ? last : null;
}

/** Timeline time advances at 1x; only the source media uses the clip's speed. */
export function createClipPlayback({
	video: original,
	getClips,
	onTime,
	onPlaying,
	onError,
	onSourceSeek,
	onVideoChange,
	canRecoverDrift,
	isDecodeBusy,
	onDecodeHealth,
}: {
	video: HTMLVideoElement;
	getClips: () => ClipRegion[];
	onTime: (timelineSeconds: number, sourceSeconds: number | null) => void;
	onPlaying: (playing: boolean) => void;
	onError: (error: unknown) => void;
	onSourceSeek?: (reason: "cut" | "seek") => void;
	onVideoChange?: (video: HTMLVideoElement) => void;
	canRecoverDrift?: () => boolean;
	isDecodeBusy?: () => boolean;
	onDecodeHealth?: (healthy: boolean) => void;
}) {
	const recovery = new PreviewRecovery();
	let video = original;
	let proxy: HTMLVideoElement | null = null;
	let proxyStart = 0;
	let proxyEnd = 0;
	// One element owns both sound and the timeline clock. The original remains
	// attached to the editor for source metadata, thumbnails and export.
	const selectVideo = (next: HTMLVideoElement) => {
		if (video === next) return;
		playRequest++;
		video.pause();
		recovery.rebase();
		video = next;
		if (video !== original) {
			video.volume = original.volume;
			video.muted = original.muted;
		}
		onVideoChange?.(video);
	};
	let timeMs = 0;
	let playing = false;
	let request: number | null = null;
	let lastTick = 0;
	let activeClip: ClipRegion | null = null;
	let playRequest = 0;
	// React replaces the region array on edits. Avoid sorting the entire
	// timeline several times per frame during uninterrupted playback.
	let regions: ClipRegion[] | undefined;
	let sorted: ClipRegion[] = [];
	let durationMs = 0;
	const duration = () => {
		const current = getClips();
		if (current !== regions) {
			regions = current;
			sorted = sortClipRegions(current);
			durationMs = getTimelineDurationMs(current, 0);
		}
		return durationMs;
	};

	const readMediaTime = () => {
		if (!activeClip || video.seeking) return;
		// Reaching the end of a temporary window is not the end of a clip.
		// Continue on the original until the next window is ready.
		const sourceSeconds =
			video === original
				? video.currentTime
				: video.ended
					? proxyEnd
					: Math.min(proxyEnd, proxyStart + video.currentTime);
		timeMs =
			video.ended && video === original
				? activeClip.endMs
				: Math.min(
						activeClip.endMs,
						Math.max(
							activeClip.startMs,
							activeClip.startMs +
								(sourceSeconds * 1000 - getClipSourceStartMs(activeClip)) /
									activeClip.speed,
						),
					);
	};
	const pause = () => {
		playRequest++;
		playing = false;
		if (request !== null) cancelAnimationFrame(request);
		request = null;
		video.pause();
		if (recovery.rate !== 1) video.playbackRate = 1;
		recovery.reset();
		if (video !== original) {
			// The media clock can advance between the last animation frame and pause.
			readMediaTime();
			selectVideo(original);
			sync(true);
		}
		onPlaying(false);
	};
	// A throttled animation clock can leave the original parked for a second
	// after a window ends. Use the decoder event without scheduling another tick.
	const onWindowEnd = (event: Event) => {
		if (!playing || video !== proxy || event.currentTarget !== video || !video.ended) return;
		readMediaTime();
		if (timeMs >= duration()) pause();
		else sync();
	};
	const setProxy = (next: HTMLVideoElement | null, start = 0, duration = next?.duration ?? 0) => {
		// Snapshot the old clock before replacing its window offset. Preparing a
		// future segment must not seek or restart the current decoder.
		if (playing) readMediaTime();
		proxy?.removeEventListener?.("ended", onWindowEnd);
		proxy = next;
		proxy?.addEventListener?.("ended", onWindowEnd);
		proxyStart = start;
		proxyEnd = start + duration;
		if (!playing || (!next && video === original)) return;
		sync();
	};
	const playSource = () => {
		const request = ++playRequest;
		void video.play().catch((error) => {
			// A deliberate seek/pause can interrupt a pending play request.
			if (!playing || request !== playRequest) return;
			if (video !== original) {
				setProxy(null);
				return;
			}
			pause();
			onError(error);
		});
	};
	const sync = (seek = false) => {
		duration();
		let clip = findSortedClip(timeMs, sorted);
		// Empty timeline space is skipped during playback. Clip positions and
		// paused seeks stay intact so editing a gap never moves source footage.
		if (playing && !clip) {
			const next = sorted.find(
				(region) => region.startMs > timeMs && region.endMs > region.startMs,
			);
			if (next) {
				timeMs = next.startMs;
				clip = next;
			}
		}
		const sourceMs = clip
			? getClipSourceStartMs(clip) + (timeMs - clip.startMs) * clip.speed
			: null;
		const nextVideo =
			playing &&
			proxy &&
			sourceMs !== null &&
			sourceMs >= proxyStart * 1000 &&
			sourceMs < proxyEnd * 1000 - 1e-7
				? proxy
				: original;
		if (video !== nextVideo) {
			selectVideo(nextVideo);
			seek = true;
		}
		if (clip !== activeClip) recovery.reset();
		if (clip && sourceMs !== null) {
			try {
				// Do not repeatedly reconfigure the media pipeline on every tick.
				if (seek || clip !== activeClip) enablePitchPreservingPlayback(video);
				const rate = clip.speed === 1 ? recovery.rate : clip.speed;
				if (video.playbackRate !== rate) video.playbackRate = rate;
			} catch (error) {
				pause();
				onError(error);
				return;
			}
			if (seek || clip !== activeClip) {
				// Clip out-points are exclusive. At the final timeline endpoint,
				// request a frame inside the clip, not EOF or the following footage.
				const atEnd = timeMs >= clip.endMs - 1e-7;
				const targetMs = atEnd
					? Math.max(getClipSourceStartMs(clip), sourceMs - 0.001)
					: sourceMs;
				const target = Math.max(
					0,
					Math.min(
						Number.isFinite(video.duration)
							? Math.max(0, video.duration - 0.000001)
							: Infinity,
						targetMs / 1000 - (video === original ? 0 : proxyStart),
					),
				);
				// Assigning currentTime even to its current value starts another
				// asynchronous seek in Chromium (especially disruptive at zero).
				if (Math.abs(video.currentTime - target) > 1e-8) {
					onSourceSeek?.(playing && !seek ? "cut" : "seek");
					video.currentTime = target;
				}
			}
			if (playing && (seek || clip !== activeClip)) playSource();
		} else {
			playRequest++;
			video.pause();
		}
		activeClip = clip;
		onTime(timeMs / 1000, sourceMs === null ? null : sourceMs / 1000);
	};
	const tick = (now: number) => {
		request = null;
		if (!playing) return;
		// Follow the media inside footage (buffering must not skip content).
		// With no clips loaded, elapsed real time is the fallback clock.
		if (!activeClip) timeMs += now - lastTick;
		else readMediaTime();
		timeMs = Math.min(duration(), timeMs);
		if (canRecoverDrift) {
			if (activeClip?.speed !== 1 || !canRecoverDrift()) recovery.reset();
			else if (video.seeking || video.paused) recovery.rebase();
			else {
				const healthy = recovery.update(now, timeMs, video, isDecodeBusy?.());
				if (healthy !== undefined) onDecodeHealth?.(healthy);
			}
		}
		lastTick = now;
		sync();
		if (!playing) return;
		if (timeMs >= duration()) pause();
		else request = requestAnimationFrame(tick);
	};
	return {
		setProxy,
		get activeVideo() {
			return video;
		},
		get isPlaying() {
			return playing;
		},
		play: async () => {
			if (playing || getClips().length === 0) return;
			if (timeMs >= duration()) timeMs = 0;
			playing = true;
			onPlaying(true);
			lastTick = performance.now();
			sync(true);
			if (playing) request = requestAnimationFrame(tick);
		},
		pause,
		seek: (seconds: number) => {
			recovery.reset();
			timeMs = Math.max(0, Math.min(duration(), seconds * 1000));
			lastTick = performance.now();
			sync(true);
		},
		refresh: () => {
			recovery.reset();
			regions = undefined;
			timeMs = Math.min(timeMs, duration());
			sync(true);
		},
		dispose: () => {
			// Never seek the original during teardown. React may have already
			// assigned the next project's URL to that same element.
			proxy?.removeEventListener?.("ended", onWindowEnd);
			proxy = null;
			selectVideo(original);
			pause();
		},
	};
}
