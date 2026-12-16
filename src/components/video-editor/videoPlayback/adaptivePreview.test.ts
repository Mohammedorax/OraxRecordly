import { describe, expect, it } from "vitest";
import { AdaptivePreview, previewResolution } from "./adaptivePreview";

describe("adaptive preview", () => {
	it("bounds automatic rendering to the proxy and allows upgrades on the original", () => {
		const preview = new AdaptivePreview(1920, 1080);
		for (let i = 0; i < 900; i++) preview.sample(i * 16, 60, null, true);
		expect(preview.quality).toBe("performance");
		for (let i = 900; i < 2000; i++) preview.sample(i * 16, 60);
		expect(preview.quality).not.toBe("performance");
	});
	it("caps only the backing buffer and handles portrait and ultrawide frames", () => {
		expect(previewResolution(3840, 2160, 1, "full")).toBe(1);
		expect(previewResolution(1920, 1080, 2, "balanced")).toBe(1);
		expect(previewResolution(2160, 3840, 1, "performance")).toBeCloseTo(1 / 3);
		expect(previewResolution(3840, 1080, 1, "economy")).toBe(0.25);
		expect(previewResolution(480, 270, 1, "economy")).toBe(1);
		expect(previewResolution(0, 0, 2, "economy")).toBe(2);
	});

	it("limits the first 4K upload and keeps small sources at native resolution", () => {
		expect(new AdaptivePreview(3840, 2160).quality).toBe("performance");
		expect(new AdaptivePreview(2560, 1440).quality).toBe("balanced");
		expect(new AdaptivePreview(3840, 2160, true).quality).toBe("economy");
		expect(new AdaptivePreview(1280, 720).quality).toBe("full");
	});

	it("does not penalize a 20 fps source playing at its native cadence", () => {
		const preview = new AdaptivePreview(1920, 1080);
		const video = {
			currentTime: 0,
			playbackRate: 1,
			paused: false,
			seeking: false,
			getVideoPlaybackQuality: () => ({
				totalVideoFrames: Math.round(video.currentTime * 20),
			}),
		};
		for (let i = 0; i < 160; i++) {
			video.currentTime = i / 20;
			preview.sample(i * 50, 60, video as HTMLVideoElement);
		}
		expect(preview.quality).toBe("full");
	});

	it("reduces the 4K upload budget when the render loop repeats stale video frames", () => {
		const preview = new AdaptivePreview(3840, 2160);
		const video = { currentTime: 0, playbackRate: 1, paused: false, seeking: false };
		for (let i = 0; i < 240; i++) {
			video.currentTime = i / 600;
			preview.sample((i * 1000) / 60, 60, video as HTMLVideoElement);
		}
		expect(preview.quality).toBe("economy");
	});

	it.each([
		[60, 40, "economy"],
		[120, 60, "performance"],
		[60, 0, "performance"],
	] as const)("tracks %i fps with %i drops per second despite a running media clock", (fps, drops, expected) => {
		const preview = new AdaptivePreview(3840, 2160);
		const video = {
			currentTime: 0,
			playbackRate: 1,
			paused: false,
			seeking: false,
			getVideoPlaybackQuality: () => ({
				totalVideoFrames: 10000 + Math.round(video.currentTime * fps),
				droppedVideoFrames: 9000 + Math.round(video.currentTime * drops),
			}),
		};
		for (let i = 0; i < 240; i++) {
			video.currentTime = i / 60;
			preview.sample((i * 1000) / 60, 60, video as HTMLVideoElement);
		}
		expect(preview.quality).toBe(expected);
	});

	it("requires sustained slowdown and respects cooldown, seeks and stable recovery", () => {
		const preview = new AdaptivePreview(1920, 1080);
		for (let t = 0; t < 3000; t += 50) preview.sample(t, 60);
		expect(preview.quality).toBe("full");
		preview.sample(3000, 60);
		expect(preview.quality).toBe("balanced");
		for (let t = 3100; t < 8000; t += 100) preview.sample(t, 60);
		expect(preview.quality).toBe("balanced");
		preview.sample(8100, 60);
		expect(preview.quality).toBe("performance");
		preview.resetSample();
		for (let t = 20000; t < 30000; t += 20) preview.sample(t, 50);
		expect(preview.quality).toBe("performance");
		preview.sample(30000, 50);
		expect(preview.quality).toBe("balanced");
	});

	it("does not count long background pauses as expensive frames", () => {
		const preview = new AdaptivePreview(1920, 1080);
		for (let t = 0; t < 3000; t += 50) preview.sample(t, 60);
		preview.resetSample();
		preview.sample(60000, 60);
		expect(preview.quality).toBe("full");
	});
});
