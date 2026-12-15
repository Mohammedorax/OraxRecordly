import GIF from "gif.js";
import type {
	AnnotationRegion,
	AutoCaptionSettings,
	CaptionCue,
	CropRegion,
	CursorClickEffectStyle,
	CursorStyle,
	CursorTelemetryPoint,
	Padding,
	SpeedRegion,
	TrimRegion,
	ZoomMotionBlurTuning,
	ZoomRegion,
	ZoomTransitionEasing,
} from "@/components/video-editor/types";
import type { KeycastKeystroke, KeycastSettings } from "@/lib/keycast/keycastModel";
import type { ClipTransitionSettings } from "@/lib/transitions/clipTransitions";
import { FrameRenderer } from "./frameRenderer";
import { calculateOutputDimensions } from "./outputDimensions";
import { StreamingVideoDecoder } from "./streamingDecoder";
import type { ExportProgress, ExportResult, GifFrameRate, GifSizePreset } from "./types";

// Kept on this module's public surface for existing deep importers/tests.
export { calculateOutputDimensions };

const GIF_WORKER_URL = new URL("gif.js/dist/gif.worker.js", import.meta.url).toString();

const PROGRESS_SAMPLE_WINDOW_MS = 1_000;

interface GifExporterConfig {
	clipRegions?: import("@/components/video-editor/types").ClipRegion[];
	videoUrl: string;
	width: number;
	height: number;
	frameRate: GifFrameRate;
	loop: boolean;
	sizePreset: GifSizePreset;
	wallpaper: string;
	zoomRegions: ZoomRegion[];
	trimRegions?: TrimRegion[];
	speedRegions?: SpeedRegion[];
	showShadow: boolean;
	shadowIntensity: number;
	backgroundBlur: number;
	zoomMotionBlur?: number;
	zoomMotionBlurTuning?: ZoomMotionBlurTuning;
	connectZooms?: boolean;
	zoomInDurationMs?: number;
	zoomInOverlapMs?: number;
	zoomOutDurationMs?: number;
	connectedZoomGapMs?: number;
	connectedZoomDurationMs?: number;
	zoomInEasing?: ZoomTransitionEasing;
	zoomOutEasing?: ZoomTransitionEasing;
	connectedZoomEasing?: ZoomTransitionEasing;
	borderRadius?: number;
	padding?: Padding | number;
	videoPadding?: Padding | number;
	cropRegion: CropRegion;
	annotationRegions?: AnnotationRegion[];
	autoCaptions?: CaptionCue[];
	autoCaptionSettings?: AutoCaptionSettings;
	cursorTelemetry?: CursorTelemetryPoint[];
	/** Recorded keystrokes for the optional on-screen key badge. */
	keycastEvents?: KeycastKeystroke[];
	keycastSettings?: KeycastSettings;
	/** Fade between clips that were cut apart while editing. */
	clipTransitionSettings?: ClipTransitionSettings;
	showCursor?: boolean;
	cursorStyle?: CursorStyle;
	cursorSize?: number;
	cursorSmoothing?: number;
	cursorSpringStiffnessMultiplier?: number;
	cursorSpringDampingMultiplier?: number;
	cursorSpringMassMultiplier?: number;
	cameraSpringStiffnessMultiplier?: number;
	cameraSpringDampingMultiplier?: number;
	cameraSpringMassMultiplier?: number;
	zoomSmoothness?: number;
	zoomClassicMode?: boolean;
	cursorMotionBlur?: number;
	cursorClickEffect?: CursorClickEffectStyle;
	cursorClickEffectColor?: string;
	cursorClickEffectScale?: number;
	cursorClickEffectOpacity?: number;
	cursorClickEffectDurationMs?: number;
	cursorClickBounce?: number;
	cursorClickBounceDuration?: number;
	cursorSway?: number;
	/** Clip name + recording date/time badge burned into every frame. */
	recordingLabelText?: string;
	previewWidth?: number;
	previewHeight?: number;
	maxDecodeQueue?: number;
	maxPendingFrames?: number;
	onProgress?: (progress: ExportProgress) => void;
}

export function getGifRepeat(loop: boolean): 0 | 1 {
	return loop ? 0 : 1;
}

export function buildGifFrameRendererConfig(
	config: GifExporterConfig,
	videoInfo: { width: number; height: number },
) {
	return {
		width: config.width,
		timelineEffects: config.clipRegions !== undefined,
		height: config.height,
		wallpaper: config.wallpaper,
		zoomRegions: config.zoomRegions,
		showShadow: config.showShadow,
		shadowIntensity: config.shadowIntensity,
		backgroundBlur: config.backgroundBlur,
		zoomMotionBlur: config.zoomMotionBlur,
		zoomMotionBlurTuning: config.zoomMotionBlurTuning,
		connectZooms: config.connectZooms,
		zoomInDurationMs: config.zoomInDurationMs,
		zoomInOverlapMs: config.zoomInOverlapMs,
		zoomOutDurationMs: config.zoomOutDurationMs,
		connectedZoomGapMs: config.connectedZoomGapMs,
		connectedZoomDurationMs: config.connectedZoomDurationMs,
		zoomInEasing: config.zoomInEasing,
		zoomOutEasing: config.zoomOutEasing,
		connectedZoomEasing: config.connectedZoomEasing,
		borderRadius: config.borderRadius,
		padding: config.padding,
		cropRegion: config.cropRegion,
		videoWidth: videoInfo.width,
		videoHeight: videoInfo.height,
		annotationRegions: config.annotationRegions,
		autoCaptions: config.autoCaptions,
		autoCaptionSettings: config.autoCaptionSettings,
		speedRegions: config.speedRegions,
		previewWidth: config.previewWidth,
		previewHeight: config.previewHeight,
		cursorTelemetry: config.cursorTelemetry,
		keycastEvents: config.keycastEvents,
		keycastSettings: config.keycastSettings,
		frameRate: config.frameRate,
		clipRegions: config.clipRegions,
		clipTransitionSettings: config.clipTransitionSettings,
		showCursor: config.showCursor,
		cursorStyle: config.cursorStyle,
		cursorSize: config.cursorSize,
		cursorSmoothing: config.cursorSmoothing,
		cursorSpringStiffnessMultiplier: config.cursorSpringStiffnessMultiplier,
		cursorSpringDampingMultiplier: config.cursorSpringDampingMultiplier,
		cursorSpringMassMultiplier: config.cursorSpringMassMultiplier,
		cameraSpringStiffnessMultiplier: config.cameraSpringStiffnessMultiplier,
		cameraSpringDampingMultiplier: config.cameraSpringDampingMultiplier,
		cameraSpringMassMultiplier: config.cameraSpringMassMultiplier,
		zoomSmoothness: config.zoomSmoothness,
		zoomClassicMode: config.zoomClassicMode,
		cursorMotionBlur: config.cursorMotionBlur,
		cursorClickEffect: config.cursorClickEffect,
		cursorClickEffectColor: config.cursorClickEffectColor,
		cursorClickEffectScale: config.cursorClickEffectScale,
		cursorClickEffectOpacity: config.cursorClickEffectOpacity,
		cursorClickEffectDurationMs: config.cursorClickEffectDurationMs,
		cursorClickBounce: config.cursorClickBounce,
		cursorClickBounceDuration: config.cursorClickBounceDuration,
		cursorSway: config.cursorSway,
		recordingLabelText: config.recordingLabelText,
	};
}

export class GifExporter {
	private config: GifExporterConfig;
	private streamingDecoder: StreamingVideoDecoder | null = null;
	private renderer: FrameRenderer | null = null;
	private gif: GIF | null = null;
	private cancelled = false;
	private exportStartTimeMs = 0;
	private progressSampleStartTimeMs = 0;
	private progressSampleStartFrame = 0;
	private lastRenderFps: number | undefined;

	constructor(config: GifExporterConfig) {
		this.config = config;
	}

	async export(): Promise<ExportResult> {
		try {
			this.cleanup();
			this.cancelled = false;
			this.exportStartTimeMs = this.getNowMs();
			this.progressSampleStartTimeMs = this.exportStartTimeMs;
			this.progressSampleStartFrame = 0;
			this.lastRenderFps = undefined;

			// Initialize streaming decoder and load video metadata
			this.streamingDecoder = new StreamingVideoDecoder({
				maxDecodeQueue: this.config.maxDecodeQueue,
				maxPendingFrames: this.config.maxPendingFrames,
			});
			const videoInfo = await this.streamingDecoder.loadMetadata(this.config.videoUrl);

			// Initialize frame renderer
			this.renderer = new FrameRenderer(buildGifFrameRendererConfig(this.config, videoInfo));
			await this.renderer.initialize();

			// Initialize GIF encoder
			// Loop: 0 = infinite loop, 1 = play once (no loop)
			const repeat = getGifRepeat(this.config.loop);
			const cores = navigator.hardwareConcurrency || 4;
			const WORKER_COUNT = Math.max(1, Math.min(8, cores - 1));

			this.gif = new GIF({
				workers: WORKER_COUNT,
				quality: 10,
				width: this.config.width,
				height: this.config.height,
				workerScript: GIF_WORKER_URL,
				repeat,
				background: "#000000",
				transparent: null,
				dither: "FloydSteinberg",
			});

			// Calculate effective duration and frame count (excluding trim regions)
			const effectiveDuration = this.streamingDecoder.getEffectiveDuration(
				this.config.trimRegions,
				this.config.speedRegions,
				this.config.clipRegions,
			);
			const totalFrames = Math.ceil(effectiveDuration * this.config.frameRate);

			// Calculate frame delay in milliseconds (gif.js uses ms)
			const frameDelay = Math.round(1000 / this.config.frameRate);

			console.log("[GifExporter] Original duration:", videoInfo.duration, "s");
			console.log("[GifExporter] Effective duration:", effectiveDuration, "s");
			console.log("[GifExporter] Total frames to export:", totalFrames);
			console.log("[GifExporter] Frame rate:", this.config.frameRate, "FPS");
			console.log("[GifExporter] Frame delay:", frameDelay, "ms");
			console.log("[GifExporter] Loop:", this.config.loop ? "infinite" : "once");
			console.log("[GifExporter] Using streaming decode (web-demuxer + VideoDecoder)");

			let frameIndex = 0;
			const frameDurationUs = 1_000_000 / this.config.frameRate;

			// Stream decode and process frames — no seeking!
			await this.streamingDecoder.decodeAll(
				this.config.frameRate,
				this.config.trimRegions,
				this.config.speedRegions,
				async (videoFrame, _exportTimestampUs, sourceTimestampMs, cursorTimestampMs) => {
					if (this.cancelled) {
						return;
					}

					const sourceTimestampUs = sourceTimestampMs * 1000;
					const cursorTimestampUs = cursorTimestampMs * 1000;
					await this.renderer!.renderFrame(
						videoFrame,
						sourceTimestampUs,
						cursorTimestampUs,
						frameDurationUs,
						frameIndex * frameDurationUs,
					);

					this.addRenderedGifFrame(frameDelay);
					frameIndex++;
					this.reportProgress(frameIndex, totalFrames);
				},
				this.config.clipRegions,
			);

			if (this.cancelled) {
				return { success: false, error: "Export cancelled" };
			}

			// Update progress to show we're now in the finalizing phase
			if (this.config.onProgress) {
				this.config.onProgress({
					currentFrame: totalFrames,
					totalFrames,
					percentage: 100,
					estimatedTimeRemaining: 0,
					phase: "finalizing",
					renderFps: this.lastRenderFps,
				});
			}

			// Render the GIF
			const blob = await new Promise<Blob | null>((resolve) => {
				this.gif!.on("finished", (blob: Blob) => {
					resolve(blob);
				});
				this.gif!.on("abort", () => resolve(null));

				// Track rendering progress
				this.gif!.on("progress", (progress: number) => {
					if (this.config.onProgress) {
						this.config.onProgress({
							currentFrame: totalFrames,
							totalFrames,
							percentage: 100,
							estimatedTimeRemaining: 0,
							phase: "finalizing",
							renderFps: this.lastRenderFps,
							renderProgress: Math.round(progress * 100),
						});
					}
				});

				// gif.js doesn't have a typed 'error' event, but we can catch errors in the try/catch
				this.gif!.render();
			});

			if (!blob || this.cancelled) return { success: false, error: "Export cancelled" };
			return { success: true, blob };
		} catch (error) {
			console.error("GIF Export error:", error);
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			this.cleanup();
		}
	}

	private addRenderedGifFrame(frameDelay: number) {
		const canvas = this.renderer!.getCanvas();
		this.gif!.addFrame(canvas, { delay: frameDelay, copy: true });
	}

	private reportProgress(currentFrame: number, totalFrames: number) {
		const nowMs = this.getNowMs();
		const elapsedSeconds = Math.max((nowMs - this.exportStartTimeMs) / 1000, 0.001);
		const averageRenderFps = currentFrame / elapsedSeconds;
		const sampleElapsedMs = Math.max(nowMs - this.progressSampleStartTimeMs, 1);
		const sampleFrameDelta = Math.max(currentFrame - this.progressSampleStartFrame, 0);
		const renderFps = (sampleFrameDelta * 1000) / sampleElapsedMs;
		const remainingFrames = Math.max(totalFrames - currentFrame, 0);
		const estimatedTimeRemaining =
			averageRenderFps > 0 ? remainingFrames / averageRenderFps : 0;
		this.lastRenderFps = renderFps;

		if (sampleElapsedMs >= PROGRESS_SAMPLE_WINDOW_MS) {
			this.progressSampleStartTimeMs = nowMs;
			this.progressSampleStartFrame = currentFrame;
		}

		if (this.config.onProgress) {
			this.config.onProgress({
				currentFrame,
				totalFrames,
				percentage: totalFrames > 0 ? (currentFrame / totalFrames) * 100 : 100,
				estimatedTimeRemaining,
				renderFps,
			});
		}
	}

	private getNowMs(): number {
		return typeof performance !== "undefined" ? performance.now() : Date.now();
	}

	cancel(): void {
		this.cancelled = true;
		if (this.streamingDecoder) {
			this.streamingDecoder.cancel();
		}
		if (this.gif) {
			this.gif.abort();
		}
		this.cleanup();
	}

	private cleanup(): void {
		if (this.streamingDecoder) {
			try {
				this.streamingDecoder.destroy();
			} catch (e) {
				console.warn("Error destroying streaming decoder:", e);
			}
			this.streamingDecoder = null;
		}

		if (this.renderer) {
			try {
				this.renderer.destroy();
			} catch (e) {
				console.warn("Error destroying renderer:", e);
			}
			this.renderer = null;
		}

		this.gif = null;
	}
}
