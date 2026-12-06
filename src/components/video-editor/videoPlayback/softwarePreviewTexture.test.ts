import { DOMAdapter, Sprite, Texture, VideoSource } from "pixi.js";
import { afterEach, expect, it, vi } from "vitest";
import { SoftwarePreviewTexture, usesSoftwarePreviewRenderer } from "./softwarePreviewTexture";

const adapter = DOMAdapter.get();
afterEach(() => DOMAdapter.set(adapter));

it("uploads one scaled image per new frame with the source sprite geometry", () => {
	const drawImage = vi.fn();
	DOMAdapter.set({
		...adapter,
		createCanvas: () =>
			({
				width: 0,
				height: 0,
				getContext: () => ({ drawImage }),
			}) as unknown as HTMLCanvasElement,
	});
	let presented = () => {};
	const video = {
		requestVideoFrameCallback: vi.fn((callback: () => void) => {
			presented = callback;
			return 1;
		}),
		cancelVideoFrameCallback: vi.fn(),
		videoWidth: 3840,
		videoHeight: 2160,
		readyState: 4,
		paused: false,
		ended: false,
		seeking: false,
	};
	const native = new Texture({
		source: new VideoSource({
			resource: video as unknown as HTMLVideoElement,
			width: 3840,
			height: 2160,
			autoLoad: false,
		}),
	});
	const sprite = new Sprite(native);
	sprite.scale.set(0.2);
	const width = sprite.width;
	const preview = new SoftwarePreviewTexture(video as unknown as HTMLVideoElement, native);
	preview.update(sprite, 0.2);
	expect(sprite.texture.source.pixelWidth).toBe(960);
	expect(sprite.texture.source.pixelHeight).toBe(540);
	expect(sprite.width).toBe(width);
	expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 960, 540);
	preview.update(sprite, 0.2);
	expect(drawImage).toHaveBeenCalledTimes(1);
	expect(native.source.autoUpdate).toBe(false);
	presented();
	preview.update(sprite, 0.2);
	expect(drawImage).toHaveBeenCalledTimes(2);
	const small = sprite.texture;
	preview.update(sprite, 0.4);
	expect(sprite.width).toBe(width);
	expect(small.destroyed).toBe(true);
	expect(sprite.texture.source.pixelWidth).toBe(1920);
	preview.update(sprite, 0.6);
	expect(sprite.texture).toBe(native);
	expect(native.source.autoUpdate).toBe(true);
	preview.update(sprite, 0.2);
	video.seeking = true;
	preview.update(sprite, 0.2);
	expect(sprite.texture).toBe(native);
	video.seeking = false;
	video.paused = true;
	preview.update(sprite, 0.2);
	expect(sprite.texture).toBe(native);
	video.paused = false;
	preview.update(sprite, 0.2);
	const final = sprite.texture;
	preview.destroy();
	expect(final.destroyed).toBe(true);
	expect(native.destroyed).toBe(false);
});

it("only uses the software path for a recognized GL adapter", () => {
	const renderer = (name: string) =>
		({ gl: { getParameter: () => name, getExtension: () => null } }) as unknown as {
			gl: WebGLRenderingContext;
		};
	expect(usesSoftwarePreviewRenderer(renderer("ANGLE (Google, Vulkan SwiftShader Device)"))).toBe(
		true,
	);
	expect(usesSoftwarePreviewRenderer(renderer("llvmpipe (LLVM)"))).toBe(true);
	expect(usesSoftwarePreviewRenderer(renderer("AMD Radeon"))).toBe(false);
	expect(usesSoftwarePreviewRenderer(renderer(""))).toBe(false);
	expect(usesSoftwarePreviewRenderer({})).toBe(false);
});

it("checks the selected WebGPU adapter and device without guessing from a hardware vendor", () => {
	expect(
		usesSoftwarePreviewRenderer({ gpu: { adapter: { info: { isFallbackAdapter: true } } } }),
	).toBe(true);
	expect(usesSoftwarePreviewRenderer({ gpu: { adapter: { isFallbackAdapter: true } } })).toBe(
		true,
	);
	expect(
		usesSoftwarePreviewRenderer({
			gpu: { adapter: { info: { architecture: "swiftshader" } } },
		}),
	).toBe(true);
	expect(
		usesSoftwarePreviewRenderer({
			gpu: {
				adapter: { info: {} },
				device: { adapterInfo: { description: "llvmpipe (LLVM)" } },
			},
		}),
	).toBe(true);
	expect(
		usesSoftwarePreviewRenderer({
			gpu: {
				adapter: { info: { vendor: "google", architecture: "", isFallbackAdapter: false } },
			},
		}),
	).toBe(false);
	expect(
		usesSoftwarePreviewRenderer({
			gpu: { adapter: { info: { vendor: "intel", description: "UHD Graphics" } } },
		}),
	).toBe(false);
	expect(usesSoftwarePreviewRenderer({ gpu: {} })).toBe(false);
});
