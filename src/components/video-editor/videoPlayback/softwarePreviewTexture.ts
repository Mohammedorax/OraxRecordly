import { CanvasSource, Rectangle, type Sprite, Texture, type VideoSource } from "pixi.js";

type AdapterInfo = Partial<
	Pick<GPUAdapterInfo, "vendor" | "architecture" | "description" | "device" | "isFallbackAdapter">
>;
type PreviewRenderer = {
	gl?: WebGLRenderingContext;
	gpu?: {
		adapter?: { info?: AdapterInfo; isFallbackAdapter?: boolean };
		device?: { adapterInfo?: AdapterInfo };
	};
};

const softwareRendererName =
	/swiftshader|llvmpipe|lavapipe|softpipe|software rasterizer|microsoft basic render/i;

/** Inspect the renderer Pixi actually initialized. Asking for a second adapter may select another GPU. */
export function usesSoftwarePreviewRenderer(renderer: PreviewRenderer): boolean {
	try {
		if (renderer.gpu) {
			const { adapter, device } = renderer.gpu;
			if (adapter?.isFallbackAdapter === true) return true;
			return [adapter?.info, device?.adapterInfo].some(
				(info) =>
					info &&
					(info.isFallbackAdapter === true ||
						softwareRendererName.test(
							[info.vendor, info.architecture, info.description, info.device].join(
								" ",
							),
						)),
			);
		}
		const gl = renderer.gl;
		if (!gl) return false;
		const debug = gl.getExtension("WEBGL_debug_renderer_info");
		const name = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
		return typeof name === "string" && softwareRendererName.test(name);
	} catch {
		return false;
	}
}

/** Resize decoded pixels before uploading them to a software GPU. The original texture
 * supplies full detail for stills and close zooms.
 */
export class SoftwarePreviewTexture {
	private small: Texture<CanvasSource> | null = null;
	private dirty = true;
	private disabled = false;
	private frameCallback: number | null = null;
	private markDirty = () => {
		this.frameCallback = null;
		this.dirty = true;
	};

	constructor(
		private readonly video: HTMLVideoElement,
		private readonly original: Texture<VideoSource>,
	) {}

	private restoreNative(sprite: Sprite) {
		this.cancelFrameCallback();
		if (!this.original.source.autoUpdate) {
			this.original.source.autoUpdate = true;
			this.original.source.update();
		}
		sprite.texture = this.original;
	}

	private cancelFrameCallback() {
		if (this.frameCallback === null) return;
		this.video.cancelVideoFrameCallback(this.frameCallback);
		this.frameCallback = null;
	}

	update(sprite: Sprite, displayScale: number): void {
		const video = this.video;
		if (
			this.disabled ||
			typeof video.requestVideoFrameCallback !== "function" ||
			video.paused ||
			video.ended ||
			video.seeking ||
			video.readyState < 2 ||
			video.videoWidth * video.videoHeight < 8_000_000 ||
			!(displayScale > 0 && displayScale <= 0.5)
		) {
			this.restoreNative(sprite);
			return;
		}
		// Power-of-two levels avoid reallocating a canvas on every zoom spring step.
		const scale = displayScale <= 0.125 ? 0.125 : displayScale <= 0.25 ? 0.25 : 0.5;
		const width = Math.ceil(video.videoWidth * scale);
		const height = Math.ceil(video.videoHeight * scale);
		try {
			if (
				!this.small ||
				this.small.source.pixelWidth !== width ||
				this.small.source.pixelHeight !== height ||
				this.small.orig.width !== video.videoWidth ||
				this.small.orig.height !== video.videoHeight
			) {
				sprite.texture = this.original;
				this.small?.destroy(true);
				this.small = null;
				const source = new CanvasSource({
					width,
					height,
					resolution: 1,
					autoDensity: false,
				});
				this.small = new Texture({
					source,
					orig: new Rectangle(0, 0, video.videoWidth, video.videoHeight),
				});
				this.dirty = true;
			}
			if (this.dirty || sprite.texture !== this.small) {
				this.small.source.context2D.drawImage(video, 0, 0, width, height);
				this.small.source.update();
				this.dirty = false;
			}
			sprite.texture = this.small;
			// Pixi eagerly uploads every update of a previously bound VideoSource,
			// even while another texture is displayed. Subscribe to decoded frames directly.
			this.original.source.autoUpdate = false;
			if (this.frameCallback === null) {
				this.frameCallback = video.requestVideoFrameCallback(this.markDirty);
			}
		} catch {
			this.disabled = true;
			this.restoreNative(sprite);
			this.small?.destroy(true);
			this.small = null;
		}
	}

	destroy() {
		this.cancelFrameCallback();
		this.small?.destroy(true);
		this.small = null;
	}
}
