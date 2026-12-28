import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClipRegion } from "../types";
import { createClipPlayback, findPreviewClipAtTimelineTime } from "./clipPlayback";

describe("clip timeline playback", () => {
	let now = 0;
	let tick: FrameRequestCallback | undefined;
	beforeEach(() => {
		now = 0;
		tick = undefined;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			tick = callback;
			return 1;
		});
		vi.stubGlobal("cancelAnimationFrame", () => {
			tick = undefined;
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
	const advance = (milliseconds: number) => {
		now += milliseconds;
		const callback = tick;
		tick = undefined;
		callback?.(now);
	};
	function setup(
		clips: ClipRegion[] = [
			{ id: "left", startMs: 0, endMs: 1000, sourceStartMs: 0, speed: 3 },
			{ id: "right", startMs: 2000, endMs: 4000, sourceStartMs: 6000, speed: 3 },
		],
		canRecoverDrift?: () => boolean,
	) {
		const video = {
			duration: 12,
			currentTime: 0,
			seeking: false,
			playbackRate: 1,
			play: vi.fn(async () => {}),
			pause: vi.fn(),
		} as unknown as HTMLVideoElement;
		const onTime = vi.fn();
		const onPlaying = vi.fn();
		const onError = vi.fn();
		const onSourceSeek = vi.fn();
		const playback = createClipPlayback({
			video,
			canRecoverDrift,
			getClips: () => clips,
			onTime,
			onPlaying,
			onError,
			onSourceSeek,
		});
		return { video, playback, onTime, onPlaying, onError, onSourceSeek };
	}
	it("recovers buffering debt without skipping footage or changing the authored speed", async () => {
		const clips = [{ id: "one", startMs: 0, endMs: 100000, sourceStartMs: 0, speed: 1 }];
		const { playback, video, onSourceSeek } = setup(clips, () => true);
		video.duration = 100;
		let frames = 0;
		let lost = 0;
		video.getVideoPlaybackQuality = () => ({
			totalVideoFrames: frames,
			droppedVideoFrames: lost,
			corruptedVideoFrames: 0,
			creationTime: now,
		});
		const step = (delta = video.playbackRate, dropped = 0) => {
			video.currentTime += delta;
			frames += 60;
			lost += dropped;
			advance(1000);
		};
		await playback.play();
		step();
		step(0.2);
		step();
		step();
		expect(video.playbackRate).toBe(1);
		step();
		expect(video.playbackRate).toBe(1.02);
		step(1, 12);
		expect(video.playbackRate).toBe(1);
		for (let i = 0; i < 45; i++) step();
		expect(video.playbackRate).toBe(1);
		expect(video.currentTime).toBeCloseTo(now / 1000, 0);
		expect(onSourceSeek).not.toHaveBeenCalled();
		expect(clips[0].speed).toBe(1);
		step(0);
		for (let i = 0; i < 3; i++) step();
		expect(video.playbackRate).toBe(1.02);
		playback.seek(20);
		expect(video.playbackRate).toBe(1);
		step();
		step(0);
		for (let i = 0; i < 3; i++) step();
		playback.pause();
		expect(video.playbackRate).toBe(1);
		clips[0].speed = 2;
		playback.refresh();
		await playback.play();
		step(0);
		for (let i = 0; i < 5; i++) step();
		expect(video.playbackRate).toBe(2);
	});

	it("continues after proxy EOF even when no animation callback fires", async () => {
		const { playback, video } = setup([
			{ id: "clip", startMs: 0, endMs: 90000, sourceStartMs: 0, speed: 1 },
		]);
		video.duration = 90;
		const proxy = Object.assign(new EventTarget(), setup().video, { ended: false });
		playback.setProxy(proxy, 30, 30);
		playback.seek(32);
		await playback.play();
		expect(playback.activeVideo).toBe(proxy);
		proxy.ended = true;
		proxy.dispatchEvent(new Event("ended"));
		expect(playback.activeVideo).toBe(video);
		expect(video.currentTime).toBe(60);
		expect(video.play).toHaveBeenCalledOnce();
		playback.dispose();
		proxy.dispatchEvent(new Event("ended"));
		expect(video.play).toHaveBeenCalledOnce();
	});

	it("prepares a future window without restarting the active decoder", async () => {
		const { playback, video, onSourceSeek } = setup([
			{ id: "clip", startMs: 0, endMs: 90000, sourceStartMs: 0, speed: 1 },
		]);
		video.duration = 90;
		const proxy = setup().video;
		await playback.play();
		video.currentTime = 3.5;
		playback.setProxy(proxy, 30, 30);
		expect(video.currentTime).toBe(3.5);
		expect(video.play).toHaveBeenCalledOnce();
		expect(onSourceSeek).not.toHaveBeenCalled();
		video.currentTime = 30.2;
		advance(30200);
		expect(playback.activeVideo).toBe(proxy);
		expect(proxy.currentTime).toBeCloseTo(0.2);
		proxy.currentTime = 4.3;
		playback.setProxy(null);
		expect(video.currentTime).toBeCloseTo(34.3);
	});

	it("crosses a source cut at the same 2.8s timeline timestamp without playing the removed footage", async () => {
		const { video, playback, onTime, onSourceSeek } = setup([
			{ id: "a", startMs: 0, endMs: 2800, sourceStartMs: 0, speed: 1 },
			{ id: "b", startMs: 2800, endMs: 5300, sourceStartMs: 3500, speed: 1 },
		]);
		playback.seek(2.799);
		expect(onTime).toHaveBeenLastCalledWith(2.799, 2.799);
		expect(onSourceSeek).toHaveBeenLastCalledWith("seek");
		await playback.play();
		video.currentTime = 2.8;
		advance(1);
		expect(onTime).toHaveBeenLastCalledWith(2.8, 3.5);
		expect(video.currentTime).toBe(3.5);
		expect(onSourceSeek).toHaveBeenLastCalledWith("cut");
		playback.seek(2.8005);
		expect(onSourceSeek).toHaveBeenLastCalledWith("seek");
		video.currentTime = 3.501;
		advance(1);
		expect(onTime).toHaveBeenLastCalledWith(2.801, 3.501);
	});
	it("reuses timeline order during playback and rebuilds after a refresh", async () => {
		const clips = [
			{ id: "second", startMs: 1000, endMs: 2000, sourceStartMs: 5000, speed: 1 },
			{ id: "first", startMs: 0, endMs: 1000, sourceStartMs: 0, speed: 1 },
		];
		const { video, playback } = setup(clips);
		const reductions = vi.spyOn(clips, "reduce");
		await playback.play();
		for (let frame = 1; frame <= 20; frame++) {
			video.currentTime = frame / 60;
			advance(16);
		}
		expect(reductions).toHaveBeenCalledTimes(1);
		clips[0].startMs = 0;
		clips[1].startMs = 1000;
		clips[1].endMs = 2000;
		playback.refresh();
		expect(video.currentTime).toBeCloseTo(5 + 20 / 60);
		expect(reductions).toHaveBeenCalledTimes(2);
	});

	it("cannot simulate playback after the final clip is deleted", async () => {
		const { video, playback, onTime } = setup([]);
		await playback.play();
		advance(1000);
		expect(playback.isPlaying).toBe(false);
		expect(video.play).not.toHaveBeenCalled();
		expect(onTime).not.toHaveBeenCalled();
	});

	it("plays proxy audio at clip speed, then restores the original at the correct paused frame", async () => {
		const { video, playback } = setup();
		const proxy = setup().video;
		video.volume = 0.42;
		video.muted = false;
		playback.setProxy(proxy);
		playback.seek(2.2);
		expect(playback.activeVideo).toBe(video);
		await playback.play();
		expect(playback.activeVideo).toBe(proxy);
		expect(video.play).not.toHaveBeenCalled();
		expect(proxy.volume).toBe(0.42);
		expect(proxy.muted).toBe(false);
		expect(proxy.playbackRate).toBe(3);
		expect(proxy.currentTime).toBeCloseTo(6.6);
		proxy.currentTime = 7.5;
		advance(300);
		playback.pause();
		expect(proxy.pause).toHaveBeenCalled();
		expect(video.currentTime).toBeCloseTo(7.5);
		expect(playback.activeVideo).toBe(video);
	});

	it("maps a temporary window to source time and never treats its end as a clip end", async () => {
		const { video, playback, onTime } = setup([
			{ id: "long", startMs: 0, endMs: 300000, sourceStartMs: 0, speed: 1 },
		]);
		const proxy = setup().video;
		Object.assign(video, { duration: 300 });
		Object.assign(proxy, { duration: 120 });
		playback.setProxy(proxy, 120, 120);
		playback.seek(122);
		await playback.play();
		expect(proxy.currentTime).toBeCloseTo(2);
		proxy.currentTime = 5;
		advance(3000);
		expect(onTime).toHaveBeenLastCalledWith(125, 125);
		// Media keeps advancing when the UI misses an animation frame.
		proxy.currentTime = 5.25;
		playback.pause();
		expect(video.currentTime).toBeCloseTo(125.25);
		expect(onTime).toHaveBeenLastCalledWith(125.25, 125.25);
		await playback.play();
		playback.seek(20);
		expect(playback.activeVideo).toBe(video);
		expect(video.currentTime).toBeCloseTo(20);
		playback.seek(239);
		expect(playback.activeVideo).toBe(proxy);
		Object.assign(proxy, { ended: true, currentTime: 120 });
		advance(1000);
		expect(playback.isPlaying).toBe(true);
		expect(playback.activeVideo).toBe(video);
		expect(video.currentTime).toBeCloseTo(240);
		expect(onTime).toHaveBeenLastCalledWith(240, 240);
	});

	it("does not surface a failed proxy as a source error or restart playback from zero", async () => {
		const { video, playback, onError } = setup();
		const proxy = setup().video;
		vi.mocked(proxy.play).mockRejectedValue(new Error("proxy decode failed"));
		await playback.play();
		video.currentTime = 1.5;
		advance(500);
		playback.setProxy(proxy);
		expect(proxy.currentTime).toBeCloseTo(1.5);
		await vi.waitFor(() => expect(playback.activeVideo).toBe(video));
		expect(video.currentTime).toBeCloseTo(1.5);
		expect(playback.isPlaying).toBe(true);
		expect(onError).not.toHaveBeenCalled();
	});

	it("does not seek a newly assigned source on proxy teardown", async () => {
		const { video, playback } = setup();
		const proxy = setup().video;
		playback.setProxy(proxy);
		await playback.play();
		proxy.currentTime = 2;
		advance(600);
		playback.dispose();
		expect(video.currentTime).toBe(0);
		expect(proxy.pause).toHaveBeenCalled();
	});

	it("seeks the active proxy across cuts and resumes on the original if disabled mid-playback", async () => {
		const { video, playback, onTime } = setup();
		const proxy = setup().video;
		playback.setProxy(proxy);
		await playback.play();
		playback.seek(2.5);
		expect(proxy.currentTime).toBeCloseTo(7.5);
		expect(video.currentTime).toBe(0);
		proxy.currentTime = 9;
		advance(500);
		playback.setProxy(null);
		expect(playback.activeVideo).toBe(video);
		expect(playback.isPlaying).toBe(true);
		expect(proxy.pause).toHaveBeenCalled();
		expect(video.currentTime).toBeCloseTo(9);
		expect(video.play).toHaveBeenCalledOnce();
		expect(onTime).toHaveBeenLastCalledWith(3, 9);
	});

	it("skips a deleted middle at 3x and resumes at the retained source in-point", async () => {
		const { video, playback, onTime } = setup();
		await playback.play();
		expect(video.playbackRate).toBe(3);
		video.currentTime = 3;
		advance(1000);
		expect(playback.isPlaying).toBe(true);
		expect(video.currentTime).toBe(6);
		expect(onTime).toHaveBeenLastCalledWith(2, 6);
		video.currentTime = 9;
		advance(1000);
		expect(onTime).toHaveBeenLastCalledWith(3, 9);
		video.currentTime = 12;
		advance(1000);
		expect(playback.isPlaying).toBe(false);
	});
	it("keeps paused gap seeks editable and skips to the next clip when play resumes", async () => {
		const { video, playback, onTime } = setup();
		playback.seek(1.25);
		expect(onTime).toHaveBeenLastCalledWith(1.25, null);
		await playback.play();
		expect(onTime).toHaveBeenLastCalledWith(2, 6);
		expect(video.play).toHaveBeenCalled();
		playback.pause();
		advance(5000);
		expect(onTime).toHaveBeenLastCalledWith(2, 6);
		await playback.play();
		video.currentTime = 6.75;
		advance(250);
		expect(onTime).toHaveBeenLastCalledWith(2.25, 6.75);
		playback.seek(1.5);
		expect(onTime).toHaveBeenLastCalledWith(2, 6);
	});
	it("skips a short gap without skipping the next clip in-point when a tick overshoots", async () => {
		const { video, playback, onTime } = setup([
			{ id: "a", startMs: 0, endMs: 1000, sourceStartMs: 0, speed: 3 },
			{ id: "b", startMs: 1010, endMs: 2000, sourceStartMs: 6000, speed: 3 },
		]);
		await playback.play();
		video.currentTime = 3.15;
		advance(1050);
		expect(onTime).toHaveBeenLastCalledWith(1.01, 6);
	});
	it("leaves a clip at source EOF even when metadata rounding extends its timeline end", async () => {
		const { video, playback, onTime } = setup([
			{ id: "a", startMs: 0, endMs: 4000, sourceStartMs: 0, speed: 3 },
		]);
		await playback.play();
		Object.assign(video, { currentTime: 11.999, ended: true });
		advance(4000);
		expect(onTime).toHaveBeenLastCalledWith(4, 12);
		expect(playback.isPlaying).toBe(false);
	});
	it("does not skip footage when source playback stalls or a seek is pending", async () => {
		const { video, playback, onTime } = setup();
		await playback.play();
		advance(5000);
		expect(onTime).toHaveBeenLastCalledWith(0, 0);
		playback.seek(3);
		Object.assign(video, { seeking: true, currentTime: 0 });
		advance(2000);
		expect(onTime).toHaveBeenLastCalledWith(3, 9);
	});
	it("skips leading gaps and plays clips from their source positions", async () => {
		const { video, playback, onTime } = setup([
			{ id: "moved", startMs: 1000, endMs: 2000, sourceStartMs: 9000, speed: 1 },
		]);
		await playback.play();
		expect(onTime).toHaveBeenLastCalledWith(1, 9);
		expect(video.currentTime).toBe(9);
		expect(video.playbackRate).toBe(1);
	});
	it("stops and reports an actual source playback failure", async () => {
		const { video, playback, onError } = setup();
		const error = new DOMException("unsupported", "NotSupportedError");
		vi.mocked(video.play).mockRejectedValue(error);
		await playback.play();
		expect(onError).toHaveBeenCalledWith(error);
		expect(playback.isPlaying).toBe(false);
	});
	it.each([
		20, 30,
	])("reports unsupported %sx without crashing or scheduling playback", async (speed) => {
		const clips = [{ id: "fast", startMs: 0, endMs: 1000, speed }];
		const { video, playback, onError } = setup(clips);
		Object.defineProperty(video, "playbackRate", {
			get: () => 1,
			set: (rate: number) => {
				if (rate > 16)
					throw new DOMException("Unsupported playback rate", "NotSupportedError");
			},
		});
		expect(() => playback.refresh()).not.toThrow();
		expect(() => playback.seek(0.5)).not.toThrow();
		await playback.play();
		expect(playback.isPlaying).toBe(false);
		expect(tick).toBeUndefined();
		expect(video.play).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({ name: "NotSupportedError" }),
		);
		expect(clips[0].speed).toBe(speed);
		clips[0].speed = 2;
		playback.refresh();
		await playback.play();
		expect(playback.isPlaying).toBe(true);
	});
	it("holds the final clip when seeking to the timeline end and restarts on play", async () => {
		const { playback, video, onTime } = setup();
		playback.seek(4);
		expect(onTime).toHaveBeenLastCalledWith(4, 12);
		expect(video.currentTime).toBeCloseTo(11.999999, 8);
		expect(video.play).not.toHaveBeenCalled();
		await playback.play();
		expect(onTime).toHaveBeenLastCalledWith(0, 0);
	});
	it("does not bounce back into a gap when the decoder lands just before a clip in-point", async () => {
		const { playback, video, onTime } = setup();
		playback.seek(2);
		await playback.play();
		video.currentTime = 5.999999;
		advance(16);
		expect(onTime).toHaveBeenLastCalledWith(2, 6);
		expect(playback.isPlaying).toBe(true);
	});

	it("does not restart decoder seeks when repeatedly selecting the start", () => {
		const { playback, video } = setup();
		let currentTime = 0;
		const setTime = vi.fn((value: number) => {
			currentTime = value;
		});
		Object.defineProperty(video, "currentTime", {
			get: () => currentTime,
			set: setTime,
		});
		playback.seek(0);
		playback.refresh();
		expect(setTime).not.toHaveBeenCalled();
		playback.seek(0.5);
		playback.seek(0);
		playback.seek(0);
		expect(setTime.mock.calls).toEqual([[1.5], [0]]);
	});
	it("holds footage inside a trimmed final out-point and selects the next in-point at a cut", () => {
		const { playback, video } = setup([
			{ id: "a", startMs: 0, endMs: 1000, sourceStartMs: 0, speed: 1 },
			{ id: "b", startMs: 1000, endMs: 2000, sourceStartMs: 6000, speed: 1 },
		]);
		playback.seek(1);
		expect(video.currentTime).toBe(6);
		playback.seek(2);
		expect(video.currentTime).toBeLessThan(7);
		expect(video.currentTime).toBeGreaterThan(6.999);
	});

	it("keeps real gaps black, chooses the next clip at cuts, and holds only the final endpoint", () => {
		const clips = [
			{ id: "a", startMs: 0, endMs: 1000, speed: 1 },
			{ id: "b", startMs: 1000, endMs: 2000, sourceStartMs: 4000, speed: 1 },
			{ id: "c", startMs: 3000, endMs: 4000, sourceStartMs: 6000, speed: 1 },
		];
		expect(findPreviewClipAtTimelineTime(999.9, clips)?.id).toBe("a");
		expect(findPreviewClipAtTimelineTime(1000, clips)?.id).toBe("b");
		expect(findPreviewClipAtTimelineTime(2000, clips)).toBeNull();
		expect(findPreviewClipAtTimelineTime(2500, clips)).toBeNull();
		expect(findPreviewClipAtTimelineTime(4000, clips)?.id).toBe("c");
		expect(findPreviewClipAtTimelineTime(4001, clips)).toBeNull();
		expect(findPreviewClipAtTimelineTime(0, [])).toBeNull();
	});
});
