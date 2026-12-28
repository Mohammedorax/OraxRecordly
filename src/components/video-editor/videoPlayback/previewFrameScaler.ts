import {
	CanvasSource,
	Rectangle,
	type Sprite,
	Texture,
	TextureSource,
	type VideoSource,
} from "pixi.js";
import { type PreviewQuality, previewResolution } from "./adaptivePreview";

// The transport owns the proxy. Pixi's VideoSource.destroy() clears the URL
// and stops playback, which would break a quality change or a subsequent play.
class BorrowedVideoSource extends TextureSource<HTMLVideoElement> {
	override uploadMethodId = "video";
	get isValid() {
		return this.resource?.readyState >= 2 && this.resource.videoWidth > 0;
	}
}

/** Downsample before uploading a large video to Pixi. The sprite keeps its
 * original logical dimensions, so cropping, annotations and camera transforms
 * do not depend on the size of the staging canvas. No encoded media is changed. */
export class PreviewFrameScaler {
	private readonly original: Texture;
	private scaled: Texture | null = null;
	private context: CanvasRenderingContext2D | null = null;
	private dirty = true;
	private frame: number | null = null;
	private frameCallback: VideoFrameRequestCallback | null = null;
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
		this.stopWatching();
		this.input = video;
		this.dirty = true;
		this.failed = false;
	}

	private stopWatching() {
		this.frameCallback = null;
		if (this.frame !== null) this.input.cancelVideoFrameCallback(this.frame);
		this.frame = null;
	}

	private watchFrames(video: HTMLVideoElement) {
		// Keep the decoder subscribed between Pixi ticks. Waiting for the next
		// draw to subscribe again can miss every other frame on a 60 Hz display.
		// Several decoded frames still cost at most one upload per draw.
		const onFrame = () => {
			if (this.frameCallback !== onFrame) return;
			this.dirty = true;
			this.frame = null;
			if (!video.paused && !video.ended && !document.hidden) {
				this.frame = video.requestVideoFrameCallback(onFrame);
			}
		};
		this.frameCallback = onFrame;
		this.frame = video.requestVideoFrameCallback(onFrame);
	}

	suspendUploads() {
		this.stopWatching();
		this.source.autoUpdate = false;
	}

	resumeUploads() {
		this.dirty = true;
		if (!this.scaled && !this.source.destroyed) {
			this.source.autoUpdate = true;
			this.source.update();
		}
	}

	invalidate() {
		this.dirty = true;
	}

	update(quality: Exclude<PreviewQuality, "auto">, onProxyFailure?: () => void) {
		const video = this.input;
		// FFmpeg already bounds proxy dimensions. A downgrade only has to lower
		// the stage resolution, never copy the decoded frame through another canvas.
		const scale =
			video === this.video
				? previewResolution(video.videoWidth, video.videoHeight, 1, quality)
				: 1;
		if ((video === this.video && scale >= 1) || this.failed) {
			this.restore();
			return;
		}
		if (video.seeking || video.readyState < 2) return;
		const width = Math.round(video.videoWidth * scale);
		const height = Math.round(video.videoHeight * scale);
		try {
			if (video !== this.video) {
				if (
					this.scaled?.source.resource !== video ||
					this.scaled.orig.width !== this.video.videoWidth ||
					this.scaled.orig.height !== this.video.videoHeight
				) {
					const texture = new Texture({
						source: new BorrowedVideoSource({
							resource: video,
							width,
							height,
							resolution: 1,
						}),
						orig: new Rectangle(0, 0, this.video.videoWidth, this.video.videoHeight),
					});
					this.source.autoUpdate = false;
					this.sprite.texture = texture;
					this.scaled?.destroy(true);
					this.scaled = texture;
					this.context = null;
					this.dirty = true;
				}
			} else if (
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
			const supportsFrames = typeof video.requestVideoFrameCallback === "function";
			if (this.dirty || !supportsFrames) {
				this.context?.drawImage(video, 0, 0, width, height);
				this.scaled.source.update();
				this.dirty = false;
			}
			if (this.frame === null && supportsFrames) {
				this.watchFrames(video);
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
		this.stopWatching();
		this.scaled?.destroy(true);
		this.scaled = null;
		this.context = null;
	}
}
