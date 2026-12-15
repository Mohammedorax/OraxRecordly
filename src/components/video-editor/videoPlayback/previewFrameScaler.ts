import { CanvasSource, Rectangle, type Sprite, Texture, type VideoSource } from "pixi.js";
import { type PreviewQuality, previewResolution } from "./adaptivePreview";

/** Downsample before uploading a large video to Pixi. The sprite keeps its
 * original logical dimensions, so cropping, annotations and camera transforms
 * do not depend on the size of the staging canvas. No encoded media is changed. */
export class PreviewFrameScaler {
	private readonly original: Texture;
	private scaled: Texture | null = null;
	private context: CanvasRenderingContext2D | null = null;
	private dirty = true;
	private frame: number | null = null;
	private failed = false;
	private input: HTMLVideoElement;

	constructor(
		private readonly video: HTMLVideoElement,
		private readonly source: VideoSource,
		private readonly sprite: Sprite,
	) {
		this.original = sprite.texture;
		this.input = video;
	}

	setInput(video: HTMLVideoElement) {
		if (this.input === video) return;
		if (this.frame !== null) this.input.cancelVideoFrameCallback(this.frame);
		this.frame = null;
		this.input = video;
		this.dirty = true;
		this.failed = false;
	}

	private onFrame = () => {
		this.dirty = true;
		this.frame = null;
	};

	invalidate() {
		this.dirty = true;
	}

	update(quality: Exclude<PreviewQuality, "auto">, onProxyFailure?: () => void) {
		const video = this.input;
		const scale = previewResolution(video.videoWidth, video.videoHeight, 1, quality);
		// A proxy always goes through the staging canvas, including at native
		// proxy resolution. The texture's geometry stays in original pixels.
		if ((video === this.video && scale >= 1) || this.failed) {
			this.restore();
			return;
		}
		if (video.seeking || video.readyState < 2) return;
		const width = Math.round(video.videoWidth * scale);
		const height = Math.round(video.videoHeight * scale);
		try {
			if (
				!this.context ||
				this.context.canvas.width !== width ||
				this.context.canvas.height !== height ||
				this.scaled?.orig.width !== this.video.videoWidth ||
				this.scaled.orig.height !== this.video.videoHeight
			) {
				const canvas = document.createElement("canvas");
				canvas.width = width;
				canvas.height = height;
				const context = canvas.getContext("2d");
				if (!context) throw new Error("2D preview context unavailable");
				const texture = new Texture({
					source: new CanvasSource({ resource: canvas, width, height, resolution: 1 }),
					orig: new Rectangle(0, 0, this.video.videoWidth, this.video.videoHeight),
				});
				this.source.autoUpdate = false;
				this.sprite.texture = texture;
				this.scaled?.destroy(true);
				this.scaled = texture;
				this.context = context;
				this.dirty = true;
			}
			if (this.dirty || !video.requestVideoFrameCallback) {
				this.context.drawImage(video, 0, 0, width, height);
				this.scaled.source.update();
				this.dirty = false;
			}
			if (this.frame === null && video.requestVideoFrameCallback) {
				this.frame = video.requestVideoFrameCallback(this.onFrame);
			}
		} catch (error) {
			this.failed = true;
			this.restore();
			if (video !== this.video) onProxyFailure?.();
			console.warn("Resuming native video texture after preview scaling failure", error);
		}
	}

	private restore() {
		if (!this.scaled) return;
		this.sprite.texture = this.original;
		this.dispose();
		this.source.autoUpdate = true;
		this.source.update();
	}

	dispose() {
		if (this.frame !== null) this.input.cancelVideoFrameCallback(this.frame);
		this.frame = null;
		this.scaled?.destroy(true);
		this.scaled = null;
		this.context = null;
	}
}
