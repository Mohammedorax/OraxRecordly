import { Sprite, Texture, type VideoSource } from "pixi.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PreviewFrameScaler } from "./previewFrameScaler";

function fixture() {
	const video = {
		videoWidth: 3840,
		videoHeight: 2160,
		readyState: 4,
		seeking: false,
		requestVideoFrameCallback: vi.fn((_callback: () => void) => 42),
		cancelVideoFrameCallback: vi.fn(),
	};
	const source = { autoUpdate: true, update: vi.fn() };
	const sprite = new Sprite(Texture.EMPTY);
	const drawImage = vi.fn();
	vi.stubGlobal("document", {
		createElement() {
			const canvas = { getContext: () => ({ canvas, drawImage }) };
			return canvas;
		},
	});
	const scaler = new PreviewFrameScaler(
		video as unknown as HTMLVideoElement,
		source as unknown as VideoSource,
		sprite,
	);
	return { scaler, sprite, video, source, drawImage };
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("preview frame scaling", () => {
	it("parks native and scaled uploads during direct playback and refreshes on return", () => {
		const { scaler, video, source, drawImage } = fixture();
		scaler.suspendUploads();
		expect(source.autoUpdate).toBe(false);
		scaler.resumeUploads();
		expect(source.autoUpdate).toBe(true);
		expect(source.update).toHaveBeenCalledOnce();
		scaler.update("performance");
		scaler.suspendUploads();
		expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(42);
		scaler.resumeUploads();
		expect(source.autoUpdate).toBe(false);
		scaler.update("performance");
		expect(drawImage).toHaveBeenCalledTimes(2);
		scaler.dispose();
	});

	it("keeps the next frame requested between draws and ignores stale callbacks", () => {
		const { scaler, video, drawImage, sprite } = fixture();
		const proxy = { ...video, videoWidth: 1280, videoHeight: 720, paused: false };
		scaler.setInput(proxy as unknown as HTMLVideoElement);
		scaler.update("performance");
		const callback = proxy.requestVideoFrameCallback.mock.calls[0][0];
		callback();
		callback();
		expect(proxy.requestVideoFrameCallback).toHaveBeenCalledTimes(3);
		const upload = vi.spyOn(sprite.texture.source, "update");
		expect(drawImage).not.toHaveBeenCalled();
		scaler.update("performance");
		expect(upload).toHaveBeenCalledTimes(1);
		proxy.paused = true;
		callback();
		expect(proxy.requestVideoFrameCallback).toHaveBeenCalledTimes(3);
		scaler.setInput(video as unknown as HTMLVideoElement);
		proxy.paused = false;
		callback();
		expect(proxy.requestVideoFrameCallback).toHaveBeenCalledTimes(3);
		scaler.dispose();
		sprite.destroy();
	});

	it("keeps 4K texture geometry during proxy playback and restores original detail on pause", () => {
		const { scaler, sprite, video, drawImage } = fixture();
		const proxy = { ...video, videoWidth: 1280, videoHeight: 720 };
		scaler.setInput(proxy as unknown as HTMLVideoElement);
		scaler.update("full");
		expect(drawImage).not.toHaveBeenCalled();
		expect(sprite.texture.source.resource).toBe(proxy);
		expect(sprite.texture.source.uploadMethodId).toBe("video");
		expect(sprite.texture.source.pixelWidth).toBe(1280);
		const direct = sprite.texture;
		scaler.update("economy");
		expect(sprite.texture).toBe(direct);
		expect(drawImage).not.toHaveBeenCalled();
		expect([sprite.texture.width, sprite.texture.height]).toEqual([3840, 2160]);
		scaler.setInput(video as unknown as HTMLVideoElement);
		expect(proxy.cancelVideoFrameCallback).toHaveBeenCalledWith(42);
		scaler.update("full");
		expect(sprite.texture).toBe(Texture.EMPTY);
		sprite.destroy();
	});
	it("coalesces video callbacks and preserves the original geometry for overlays", () => {
		const { scaler, sprite, video, source, drawImage } = fixture();
		scaler.update("economy");
		const reduced = sprite.texture;
		expect([reduced.width, reduced.height]).toEqual([3840, 2160]);
		expect([reduced.source.pixelWidth, reduced.source.pixelHeight]).toEqual([960, 540]);
		expect(source.autoUpdate).toBe(false);
		scaler.update("economy");
		expect(drawImage).toHaveBeenCalledTimes(1);
		video.requestVideoFrameCallback.mock.calls[0][0]();
		scaler.update("economy");
		expect(drawImage).toHaveBeenCalledTimes(2);
		scaler.update("full");
		expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(42);
		expect(reduced.destroyed).toBe(true);
		expect(sprite.texture).toBe(Texture.EMPTY);
		expect(source.autoUpdate).toBe(true);
		expect(source.update).toHaveBeenCalledTimes(1);
		sprite.destroy();
	});

	it("suspends during a seek, redraws on seek completion and releases resources", () => {
		const { scaler, sprite, video, drawImage } = fixture();
		scaler.update("balanced");
		const first = sprite.texture;
		video.seeking = true;
		scaler.update("performance");
		expect(drawImage).toHaveBeenCalledTimes(1);
		video.seeking = false;
		scaler.invalidate();
		scaler.update("performance");
		expect(first.destroyed).toBe(true);
		expect(drawImage).toHaveBeenLastCalledWith(video, 0, 0, 1280, 720);
		scaler.dispose();
		expect(sprite.texture.destroyed).toBe(true);
		sprite.destroy();
	});

	it("restores direct playback on a failed canvas draw and avoids retry storms", () => {
		const { scaler, sprite, source, drawImage } = fixture();
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		drawImage.mockImplementation(() => {
			throw new Error("lost canvas");
		});
		scaler.update("performance");
		scaler.update("performance");
		expect(drawImage).toHaveBeenCalledTimes(1);
		expect(sprite.texture).toBe(Texture.EMPTY);
		expect(source.autoUpdate).toBe(true);
		sprite.destroy();
	});
});
