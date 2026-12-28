import { expect, it, vi } from "vitest";
import { PreviewRecovery } from "./previewRecovery";

it("backs off immediately under GPU pressure and keeps the original debt", () => {
	const recovery = new PreviewRecovery();
	let frames = 0;
	const video = {
		getVideoPlaybackQuality: () => ({ totalVideoFrames: frames, droppedVideoFrames: 0 }),
	} as HTMLVideoElement;
	const tick = (s: number, busy = false) => {
		frames += 60;
		recovery.update(s * 1000, Math.max(0, s * 1000 - 650), video, busy);
	};
	for (let t = 0; t <= 4; t++) tick(t);
	expect(recovery.rate).toBe(1.02);
	tick(4.1, true);
	expect(recovery.rate).toBe(1);
	tick(5, true);
	tick(6);
	tick(7);
	expect(recovery.rate).toBe(1);
	tick(8);
	expect(recovery.rate).toBe(1.02);
});

function harness(end = 41) {
	const meter = new PreviewRecovery();
	const seek = vi.fn();
	const video = {
		readyState: 2,
		networkState: 1,
		paused: false,
		ended: false,
		seeking: false,
		error: null,
		buffered: { length: 1, start: () => 0, end: () => end },
		getVideoPlaybackQuality: () => ({ totalVideoFrames: 1530, droppedVideoFrames: 448 }),
		get currentTime() {
			return 25.370712;
		},
		set currentTime(value: number) {
			seek(value);
		},
	} as unknown as HTMLVideoElement;
	return { video, seek, tick: (s: number) => meter.update(s * 1000, 25370.712, video) };
}
it("re-primes a buffered decoder once at the identical position after three stationary samples", () => {
	const { seek, tick } = harness();
	for (let t = 0; t < 3; t++) tick(t);
	expect(seek).not.toHaveBeenCalled();
	for (let t = 3; t < 90; t++) tick(t);
	expect(seek).toHaveBeenCalledExactlyOnceWith(25.370712);
});

it("re-arms after slow decoded progress, without looping on a second freeze", () => {
	const { video, seek } = harness();
	const recovery = new PreviewRecovery();
	let frames = 1500;
	video.getVideoPlaybackQuality = () =>
		({ totalVideoFrames: frames, droppedVideoFrames: 0 }) as VideoPlaybackQuality;
	const tick = (s: number, time: number) => recovery.update(s * 1000, time, video, true);
	for (let s = 0; s <= 3; s++) tick(s, 25000);
	expect(seek).toHaveBeenCalledTimes(1);
	recovery.rebase();
	tick(7, 25000);
	frames += 30;
	tick(8, 25500);
	for (let s = 9; s < 38; s++) tick(s, 25500);
	expect(seek).toHaveBeenCalledTimes(1);
	for (let s = 38; s <= 120; s++) tick(s, 25500);
	expect(seek).toHaveBeenCalledTimes(2);
});
it("does not seek over a buffer boundary or interfere with playback controls", () => {
	for (const state of [
		{ paused: true },
		{ ended: true },
		{ seeking: true },
		{ networkState: 2 },
		{ readyState: 4 },
		{ error: { code: 3 } },
		{},
	]) {
		const { video, seek, tick } = harness(Object.keys(state).length ? 41 : 25.5);
		Object.assign(video, state);
		for (let t = 0; t <= 10; t++) tick(t);
		expect(seek).not.toHaveBeenCalled();
	}
});
