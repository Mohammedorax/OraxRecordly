import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareCaptureTrack } from "./prepareCaptureTrack";

function fixture(settleWindowsAudio = false, handoff = false) {
	vi.useFakeTimers();
	const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn() });
	const probe = {
		play: vi.fn(async () => {}),
		pause: vi.fn(),
		srcObject: null,
		onloadeddata: null as (() => void) | null,
		muted: false,
	};
	vi.stubGlobal("document", { createElement: () => probe });
	vi.stubGlobal(
		"MediaStream",
		class {
			constructor(public tracks: MediaStreamTrack[]) {}
		},
	);
	const done = prepareCaptureTrack(
		track as unknown as MediaStreamTrack,
		settleWindowsAudio,
		handoff,
	);
	return { track, probe, done };
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("browser recording startup", () => {
	it.each([
		"stop",
		"timeout",
		"ended",
	])("keeps the probe across startup and releases once on %s", async (event) => {
		const { track, probe, done } = fixture(true, true);
		probe.onloadeddata?.();
		await vi.advanceTimersByTimeAsync(1600);
		const release = await done;
		expect(probe.srcObject).not.toBeNull();
		if (event === "stop") release?.();
		if (event === "ended") track.dispatchEvent(new Event("ended"));
		if (event === "timeout") await vi.advanceTimersByTimeAsync(2000);
		expect(probe.srcObject).toBeNull();
		release?.();
		expect(probe.pause).toHaveBeenCalledOnce();
		expect(track.stop).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
	it.each([
		"ended",
		"settled",
		"no frames",
	])("bounds Windows audio startup and releases on %s", async (event) => {
		const { track, probe, done } = fixture(true);
		if (event !== "no frames") probe.onloadeddata?.();
		await vi.advanceTimersByTimeAsync(500);
		expect(probe.pause).not.toHaveBeenCalled();
		if (event === "ended") track.dispatchEvent(new Event("ended"));
		else await vi.advanceTimersByTimeAsync(event === "settled" ? 1100 : 1900);
		await done;
		expect(probe.srcObject).toBeNull();
		expect(vi.getTimerCount()).toBe(0);
	});
	it.each([
		"frame",
		"ended",
		"timeout",
	])("releases the muted probe on %s without stopping the track", async (event) => {
		const { track, probe, done } = fixture();
		expect(probe.muted).toBe(true);
		expect(probe.srcObject).toMatchObject({ tracks: [track] });
		if (event === "frame") probe.onloadeddata?.();
		else if (event === "ended") track.dispatchEvent(new Event("ended"));
		else await vi.advanceTimersByTimeAsync(1200);
		await done;
		expect(probe.srcObject).toBeNull();
		expect(probe.onloadeddata).toBeNull();
		expect(probe.pause).toHaveBeenCalledOnce();
		expect(track.stop).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
});
