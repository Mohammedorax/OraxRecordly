import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearFrameCache,
	extractFilmstrip,
	frameCacheKey,
	readCachedFilmstrip,
	readCachedFrame,
	writeCachedFrame,
} from "./frameCache";

/** Stand-in for an `ImageBitmap`; the Node test environment has no DOM decoder. */
function fakeBitmap() {
	return { close: vi.fn() };
}

afterEach(() => {
	clearFrameCache();
	vi.unstubAllGlobals();
});

describe("filmstrip frame cache keys", () => {
	it("buckets nearby sample times onto the same key", () => {
		expect(frameCacheKey("/clips/a.mp4", 1004)).toBe(frameCacheKey("/clips/a.mp4", 1049));
	});

	it("keeps sample times more than a bucket apart distinct", () => {
		expect(frameCacheKey("/clips/a.mp4", 1004)).not.toBe(frameCacheKey("/clips/a.mp4", 1204));
	});

	it("never mixes two sources in the same bucket", () => {
		expect(frameCacheKey("/clips/a.mp4", 1000)).not.toBe(frameCacheKey("/clips/b.mp4", 1040));
	});
});

describe("filmstrip extraction abort handling", () => {
	it("resolves empty for an aborted request without creating a decoder or bitmap", async () => {
		// This environment has no DOM, so reaching <video>/createImageBitmap would throw:
		// resolving here proves the abort branch bails out before any decoding work.
		const controller = new AbortController();
		controller.abort();

		await expect(
			extractFilmstrip("/clips/a.mp4", [0, 1000], controller.signal),
		).resolves.toEqual([]);
	});
});

describe("filmstrip playback deferral", () => {
	function mockVideo() {
		const video = Object.assign(new EventTarget(), {
			currentTime: 0,
			duration: 10,
			videoWidth: 3840,
			videoHeight: 2160,
			pause: vi.fn(),
			load: vi.fn(),
			removeAttribute: vi.fn(),
		});
		Object.defineProperty(video, "src", {
			set: () => queueMicrotask(() => video.dispatchEvent(new Event("loadeddata"))),
		});
		const create = vi.fn(() => video);
		vi.stubGlobal("document", { createElement: create });
		return { video, create };
	}

	it("reads cached samples in place during playback and decodes only missing slots on pause", async () => {
		const { create, video } = mockVideo();
		const cached = fakeBitmap() as unknown as ImageBitmap;
		const decoded = fakeBitmap() as unknown as ImageBitmap;
		const decode = vi.fn().mockResolvedValue(decoded);
		vi.stubGlobal("createImageBitmap", decode);
		const path = "blob:filmstrip";
		writeCachedFrame(frameCacheKey(path, 2000), cached);
		expect(readCachedFilmstrip(path, [0, 2000])).toEqual([undefined, cached]);
		expect(readCachedFilmstrip("blob:another", [0, 2000])).toEqual([undefined, undefined]);
		expect(create).not.toHaveBeenCalled();
		expect(decode).not.toHaveBeenCalled();
		await expect(
			extractFilmstrip(path, [0, 2000], new AbortController().signal),
		).resolves.toEqual([decoded, cached]);
		expect(decode).toHaveBeenCalledTimes(1);
		expect(video.removeAttribute).toHaveBeenCalledWith("src");
		expect(video.load).toHaveBeenCalledOnce();
	});

	it("closes an in-flight bitmap and releases the video after a source switch or play", async () => {
		const { video } = mockVideo();
		let finishDecode!: (bitmap: ImageBitmap) => void;
		let notifyStart!: () => void;
		const started = new Promise<void>((resolve) => {
			notifyStart = resolve;
		});
		vi.stubGlobal(
			"createImageBitmap",
			() =>
				new Promise<ImageBitmap>((resolve) => {
					finishDecode = resolve;
					notifyStart();
				}),
		);
		const controller = new AbortController();
		const result = extractFilmstrip("blob:old-source", [0, 1000], controller.signal);
		await started;
		controller.abort();
		const stale = fakeBitmap();
		finishDecode(stale as unknown as ImageBitmap);
		await expect(result).resolves.toEqual([]);
		expect(stale.close).toHaveBeenCalledOnce();
		expect(readCachedFilmstrip("blob:old-source", [0])).toEqual([undefined]);
		expect(video.pause).toHaveBeenCalledOnce();
		expect(video.removeAttribute).toHaveBeenCalledWith("src");
		expect(video.load).toHaveBeenCalledOnce();
	});
});

describe("filmstrip frame cache lifetime", () => {
	it("closes the bitmap evicted by the 256 entry bound", () => {
		const bitmaps = Array.from({ length: 257 }, () => fakeBitmap());
		bitmaps.forEach((bitmap, index) =>
			writeCachedFrame(`/clips/a.mp4:${index}`, bitmap as unknown as ImageBitmap),
		);

		expect(bitmaps[0].close).toHaveBeenCalledTimes(1);
		expect(bitmaps[1].close).not.toHaveBeenCalled();
		expect(bitmaps[256].close).not.toHaveBeenCalled();
		expect(readCachedFrame("/clips/a.mp4:0")).toBeUndefined();
	});

	it("closes the bitmap it replaces when a bucket is rewritten", () => {
		const first = fakeBitmap();
		const second = fakeBitmap();
		writeCachedFrame("/clips/a.mp4:10", first as unknown as ImageBitmap);
		writeCachedFrame("/clips/a.mp4:10", second as unknown as ImageBitmap);

		expect(first.close).toHaveBeenCalledTimes(1);
		expect(second.close).not.toHaveBeenCalled();
		expect(readCachedFrame("/clips/a.mp4:10")).toBe(second);
	});

	it("closes every cached bitmap when the cache is cleared", () => {
		const bitmap = fakeBitmap();
		writeCachedFrame("/clips/a.mp4:20", bitmap as unknown as ImageBitmap);
		clearFrameCache();

		expect(bitmap.close).toHaveBeenCalledTimes(1);
		expect(readCachedFrame("/clips/a.mp4:20")).toBeUndefined();
	});
});
