import { Application, Container, Graphics, Rectangle, Sprite, Texture } from "pixi.js";
import { MotionBlurFilter } from "pixi-filters/motion-blur";
import { ZoomBlurFilter } from "pixi-filters/zoom-blur";
import { createCaptionLayoutCache } from "@/components/video-editor/captionLayout";
import type { CursorEffects } from "@/components/video-editor/cursorButtons";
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
	ZoomMotionBlurTuning,
	ZoomRegion,
	ZoomTransitionEasing,
} from "@/components/video-editor/types";
import { BASE_PREVIEW_HEIGHT, BASE_PREVIEW_WIDTH } from "@/components/video-editor/types";
import { DEFAULT_FOCUS } from "@/components/video-editor/videoPlayback/constants";
import {
	type CursorFollowCameraState,
	createCursorFollowCameraState,
} from "@/components/video-editor/videoPlayback/cursorFollowCamera";
import {
	DEFAULT_CURSOR_CONFIG,
	PixiCursorOverlay,
	preloadCursorAssets,
} from "@/components/video-editor/videoPlayback/cursorRenderer";
import {
	computePaddedLayout,
	scalePreviewBorderRadius,
} from "@/components/video-editor/videoPlayback/layoutUtils";
import {
	createSpringState,
	getZoomSpringConfig,
	resetSpringState,
	type SpringState,
	stepSpringValue,
} from "@/components/video-editor/videoPlayback/motionSmoothing";
import { getSceneEffectMetrics } from "@/components/video-editor/videoPlayback/sceneEffects";
import { resolveSceneZoomTarget } from "@/components/video-editor/videoPlayback/sceneMotion";
import {
	applyZoomTransform,
	computeZoomTransform,
	createMotionBlurState,
	type MotionBlurState,
} from "@/components/video-editor/videoPlayback/zoomTransform";
import { getAssetPath, getExportableVideoUrl, getRenderableAssetUrl } from "@/lib/assetPath";
import { drawSquircleOnCanvas, drawSquircleOnGraphics } from "@/lib/geometry/squircle";
import {
	type KeycastKeystroke,
	type KeycastSettings,
	normalizeKeycastSettings,
} from "@/lib/keycast/keycastModel";
import { detectMacPlatform, renderKeycastBadge } from "@/lib/keycast/keycastRenderer";
import { getEffectiveVideoStreamDurationSeconds } from "@/lib/mediaTiming";
import {
	destroyPixiApplication,
	initializePixiApplicationWithTimeout,
} from "@/lib/pixiApplicationLifecycle";
import {
	type ClipTransitionClipLike,
	type ClipTransitionSettings,
	type ClipTransitionWindow,
	clipTransitionMixProgress,
	findActiveTransitionWindow,
	paintClipTransitionCoverage,
	prepareClipTransitionWindows,
	resolveTransitionClockMs,
} from "@/lib/transitions/clipTransitions";
import { isVideoWallpaperSource } from "@/lib/wallpapers";
import { renderAnnotations } from "./annotationRenderer";
import { renderCaptions } from "./captionRenderer";
import { ForwardFrameSource } from "./forwardFrameSource";
import { resolveMediaElementSource } from "./localMediaSource";
import { paintRecordingLabel, sampleVideoAboveLabel } from "./recordingLabel";

interface FrameRenderConfig {
	/** Output frame rate; used to capture a dissolve's outgoing frame one frame early. */
	frameRate?: number;
	timelineEffects?: boolean;
	width: number;
	height: number;
	preferredRenderBackend?: "webgl" | "webgpu";
	wallpaper: string;
	zoomRegions: ZoomRegion[];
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
	cropRegion: CropRegion;
	videoWidth: number;
	videoHeight: number;
	annotationRegions?: AnnotationRegion[];
	autoCaptions?: CaptionCue[];
	autoCaptionSettings?: AutoCaptionSettings;
	speedRegions?: SpeedRegion[];
	previewWidth?: number;
	previewHeight?: number;
	cursorTelemetry?: CursorTelemetryPoint[];
	/** Recorded keystrokes for the optional on-screen key badge. */
	keycastEvents?: KeycastKeystroke[];
	keycastSettings?: KeycastSettings;
	/** Fade between clips that were cut apart while editing. */
	clipRegions?: readonly ClipTransitionClipLike[];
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
	cursorEffects?: CursorEffects;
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
}

interface AnimationState {
	scale: number;
	appliedScale: number;
	focusX: number;
	focusY: number;
	progress: number;
	x: number;
	y: number;
}

type ExportRenderBackend = "webgl" | "webgpu";
type PixiRendererAttempt = {
	backend: ExportRenderBackend;
	message: string;
};

const PIXI_RENDERER_INIT_TIMEOUT_MS = 8_000;
const BACKGROUND_MEDIA_ELEMENT_READY_TIMEOUT_MS = 5_000;

function isCanvasRenderer(renderer: Application): boolean {
	const rendererName = renderer?.renderer?.constructor?.name?.toLowerCase();
	return Boolean(
		rendererName &&
			(rendererName.includes("canvasrenderer") || rendererName.includes("canvas")),
	);
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "Unknown renderer init error");
}

function summarizeRendererAttempts(attempts: readonly PixiRendererAttempt[]): string {
	const details = attempts.map((attempt) => `${attempt.backend}: ${attempt.message}`).join(" | ");
	return `No supported Pixi export backend was available. Attempted: ${details}`;
}

interface VideoTextureSource {
	resource: VideoFrame | CanvasImageSource;
	update: () => void;
}

type PixiTextureInput = Parameters<typeof Texture.from>[0];

interface LayoutCache {
	stageSize: { width: number; height: number };
	videoSize: { width: number; height: number };
	baseScale: number;
	baseOffset: { x: number; y: number };
	maskRect: {
		x: number;
		y: number;
		width: number;
		height: number;
		sourceCrop: CropRegion;
	};
}

function createAnimationState(): AnimationState {
	return {
		scale: 1,
		appliedScale: 1,
		focusX: DEFAULT_FOCUS.cx,
		focusY: DEFAULT_FOCUS.cy,
		progress: 0,
		x: 0,
		y: 0,
	};
}

function configureHighQuality2DContext(
	context: CanvasRenderingContext2D | null,
): CanvasRenderingContext2D | null {
	if (!context) {
		return null;
	}

	context.imageSmoothingEnabled = true;
	context.imageSmoothingQuality = "high";

	return context;
}

// Renders video frames with all effects (background, zoom, crop, blur, shadow) to an offscreen canvas for export.

export class FrameRenderer {
	private app: Application | null = null;
	private cameraContainer: Container | null = null;
	private videoEffectsContainer: Container | null = null;
	private videoContainer: Container | null = null;
	private cursorContainer: Container | null = null;
	private videoSprite: Sprite | null = null;
	private videoTextureSource: VideoTextureSource | null = null;
	private staticVideoLayer: CanvasRenderingContext2D | null = null;
	private backgroundSprite: HTMLCanvasElement | null = null;
	private maskGraphics: Graphics | null = null;
	private zoomBlurFilter: ZoomBlurFilter | null = null;
	private motionBlurFilter: MotionBlurFilter | null = null;
	private shadowCanvas: HTMLCanvasElement | null = null;
	private shadowCtx: CanvasRenderingContext2D | null = null;
	private compositeCanvas: HTMLCanvasElement | null = null;
	private transitionWindows: readonly ClipTransitionWindow[] = [];
	/** Held outgoing frame for a cross-dissolve in this canvas pipeline. */
	private crossfadeHold: HTMLCanvasElement | null = null;
	private crossfadeHoldKey: string | null = null;
	private compositeCtx: CanvasRenderingContext2D | null = null;
	private backgroundForwardFrameSource: ForwardFrameSource | null = null;
	private backgroundForwardFrameSourceUrl: string | null = null;
	private backgroundForwardFrameDurationSec: number | null = null;
	private backgroundDecodedFrame: VideoFrame | null = null;
	private backgroundVideoElement: HTMLVideoElement | null = null;
	private backgroundCtx: CanvasRenderingContext2D | null = null;
	private backgroundSeekPromise: Promise<void> | null = null;
	private lastSyncedBackgroundLoopTimeSec: number | null = null;
	private cleanupBackgroundSource: (() => void) | null = null;
	private config: FrameRenderConfig;
	private animationState: AnimationState;
	private motionBlurState: MotionBlurState;
	private layoutCache: LayoutCache | null = null;
	private captionLayoutCache = createCaptionLayoutCache();
	private springScale: SpringState;
	private springX: SpringState;
	private springY: SpringState;
	private cursorFollowCamera: CursorFollowCameraState;
	private lastContentTimeMs: number | null = null;
	private cursorOverlay: PixiCursorOverlay | null = null;

	constructor(config: FrameRenderConfig) {
		this.config = config;
		this.animationState = createAnimationState();
		this.motionBlurState = createMotionBlurState();
		this.springScale = createSpringState(1);
		this.springX = createSpringState(0);
		this.springY = createSpringState(0);
		this.cursorFollowCamera = createCursorFollowCameraState();
	}

	private async createPixiApplication(
		canvas: HTMLCanvasElement,
	): Promise<{ app: Application; backend: ExportRenderBackend }> {
		const baseOptions = {
			canvas,
			width: this.config.width,
			height: this.config.height,
			backgroundAlpha: 0,
			antialias: true,
			failIfMajorPerformanceCaveat: false,
			resolution: 1,
			autoDensity: true,
			autoStart: false,
			sharedTicker: false,
			powerPreference: "high-performance" as const,
		};

		const preferredRenderBackend = this.config.preferredRenderBackend;
		const backendOrder =
			preferredRenderBackend === "webgpu"
				? (["webgpu", "webgl"] as const)
				: preferredRenderBackend === "webgl"
					? (["webgl", "webgpu"] as const)
					: (["webgl", "webgpu"] as const);
		const failures: PixiRendererAttempt[] = [];

		for (const backend of backendOrder) {
			if (backend === "webgpu" && !(typeof navigator !== "undefined" && "gpu" in navigator)) {
				failures.push({
					backend,
					message: "WebGPU runtime is unavailable in this environment.",
				});
				continue;
			}

			const app = new Application();
			const initStarted = typeof performance === "undefined" ? Date.now() : performance.now();
			try {
				await initializePixiApplicationWithTimeout(
					app,
					{
						...baseOptions,
						preference: backend,
					},
					PIXI_RENDERER_INIT_TIMEOUT_MS,
					backend,
				);
				const elapsed = Math.round(
					(typeof performance === "undefined" ? Date.now() : performance.now()) -
						initStarted,
				);
				if (isCanvasRenderer(app)) {
					throw new Error(
						`Renderer initialized with unsupported fallback backend after ${elapsed}ms: ${app.renderer.constructor?.name ?? "unknown"}`,
					);
				}
				return { app, backend };
			} catch (error) {
				const elapsed = Math.round(
					(typeof performance === "undefined" ? Date.now() : performance.now()) -
						initStarted,
				);
				failures.push({
					backend,
					message: `${toErrorMessage(error)} (after ${elapsed}ms)`,
				});
				console.warn(
					`[FrameRenderer] ${backend} renderer unavailable after ${elapsed}ms; trying next backend.`,
					error,
				);
				destroyPixiApplication(app, `${backend} export renderer initialization`);
			}
		}

		throw new Error(summarizeRendererAttempts(failures));
	}

	async initialize(): Promise<void> {
		let cursorOverlayEnabled = true;
		try {
			await preloadCursorAssets();
		} catch (error) {
			cursorOverlayEnabled = false;
			console.warn(
				"[FrameRenderer] Native cursor assets are unavailable; continuing export without cursor overlay.",
				error,
			);
		}

		// Create canvas for rendering
		const canvas = document.createElement("canvas");
		canvas.width = this.config.width;
		canvas.height = this.config.height;

		// Try to set colorSpace if supported (may not be available on all platforms)
		try {
			if (canvas && "colorSpace" in canvas) {
				canvas.colorSpace = "srgb";
			}
		} catch (error) {
			// Silently ignore colorSpace errors on platforms that don't support it
			console.warn("[FrameRenderer] colorSpace not supported on this platform:", error);
		}

		// Initialize PixiJS with optimized settings for export performance
		const { app, backend } = await this.createPixiApplication(canvas);
		this.app = app;
		console.log(`[FrameRenderer] Export renderer backend: ${backend}`);

		// Setup containers
		this.cameraContainer = new Container();
		this.videoEffectsContainer = new Container();
		this.videoContainer = new Container();
		this.cursorContainer = new Container();
		this.app.stage.addChild(this.cameraContainer);
		this.cameraContainer.addChild(this.videoEffectsContainer);
		this.cameraContainer.addChild(this.cursorContainer);
		this.videoEffectsContainer.addChild(this.videoContainer);

		if (cursorOverlayEnabled) {
			this.cursorOverlay = new PixiCursorOverlay({
				dotRadius: DEFAULT_CURSOR_CONFIG.dotRadius * (this.config.cursorSize ?? 1.4),
				style: this.config.cursorStyle ?? "tahoe",
				smoothingFactor:
					this.config.cursorSmoothing ?? DEFAULT_CURSOR_CONFIG.smoothingFactor,
				springTuning: {
					stiffnessMultiplier: this.config.cursorSpringStiffnessMultiplier,
					dampingMultiplier: this.config.cursorSpringDampingMultiplier,
					massMultiplier: this.config.cursorSpringMassMultiplier,
				},
				motionBlur: this.config.cursorMotionBlur ?? 0,
				cursorEffects: this.config.cursorEffects,
				clickEffect: this.config.cursorClickEffect ?? DEFAULT_CURSOR_CONFIG.clickEffect,
				clickEffectColor:
					this.config.cursorClickEffectColor ?? DEFAULT_CURSOR_CONFIG.clickEffectColor,
				clickEffectScale:
					this.config.cursorClickEffectScale ?? DEFAULT_CURSOR_CONFIG.clickEffectScale,
				clickEffectOpacity:
					this.config.cursorClickEffectOpacity ??
					DEFAULT_CURSOR_CONFIG.clickEffectOpacity,
				clickEffectDurationMs:
					this.config.cursorClickEffectDurationMs ??
					DEFAULT_CURSOR_CONFIG.clickEffectDurationMs,
				clickBounce: this.config.cursorClickBounce ?? DEFAULT_CURSOR_CONFIG.clickBounce,
				clickBounceDuration:
					this.config.cursorClickBounceDuration ??
					DEFAULT_CURSOR_CONFIG.clickBounceDuration,
				sway: this.config.cursorSway ?? DEFAULT_CURSOR_CONFIG.sway,
			});
		}

		// Setup background (render separately, not in PixiJS)
		await this.setupBackground();

		if ((this.config.zoomMotionBlur ?? 0) > 0) {
			this.zoomBlurFilter = new ZoomBlurFilter({ strength: 0, maxKernelSize: 13 });
			this.motionBlurFilter = new MotionBlurFilter([0, 0], 5, 0);
			this.videoContainer.filterArea = new Rectangle(
				0,
				0,
				this.config.width,
				this.config.height,
			);
			this.videoContainer.filters = [this.motionBlurFilter, this.zoomBlurFilter];
		} else {
			this.videoContainer.filters = null;
		}

		// Setup composite canvas for final output with shadows
		this.compositeCanvas = document.createElement("canvas");
		this.compositeCanvas.width = this.config.width;
		this.compositeCanvas.height = this.config.height;
		this.compositeCtx = configureHighQuality2DContext(
			this.compositeCanvas.getContext("2d", {
				willReadFrequently: false,
			}),
		);

		if (!this.compositeCtx) {
			throw new Error("Failed to get 2D context for composite canvas");
		}

		// Setup shadow canvas if needed
		if (this.config.showShadow) {
			this.shadowCanvas = document.createElement("canvas");
			this.shadowCanvas.width = this.config.width;
			this.shadowCanvas.height = this.config.height;
			this.shadowCtx = configureHighQuality2DContext(
				this.shadowCanvas.getContext("2d", {
					willReadFrequently: false,
				}),
			);

			if (!this.shadowCtx) {
				throw new Error("Failed to get 2D context for shadow canvas");
			}
		}

		// Setup mask
		this.maskGraphics = new Graphics();
		this.videoEffectsContainer.addChild(this.maskGraphics);
		this.videoContainer.mask = this.maskGraphics;
		if (this.cursorOverlay) {
			this.cursorContainer.addChild(this.cursorOverlay.container);
		}
	}

	private async setupBackground(): Promise<void> {
		const wallpaper = await this.resolveWallpaperForExport(this.config.wallpaper);

		// Create background canvas for separate rendering (not affected by zoom)
		const bgCanvas = document.createElement("canvas");
		bgCanvas.width = this.config.width;
		bgCanvas.height = this.config.height;
		const bgCtx = configureHighQuality2DContext(bgCanvas.getContext("2d"));

		if (!bgCtx) {
			throw new Error("Failed to get 2D context for background canvas");
		}

		this.backgroundCtx = bgCtx;
		this.backgroundForwardFrameSource?.cancel();
		void this.backgroundForwardFrameSource?.destroy();
		this.backgroundForwardFrameSource = null;
		this.backgroundForwardFrameSourceUrl = null;
		this.backgroundForwardFrameDurationSec = null;
		this.closeBackgroundDecodedFrame();
		this.cleanupBackgroundSource?.();
		this.cleanupBackgroundSource = null;
		this.lastSyncedBackgroundLoopTimeSec = null;
		if (this.backgroundVideoElement) {
			this.backgroundVideoElement.pause();
			this.backgroundVideoElement.src = "";
			this.backgroundVideoElement.load();
			this.backgroundVideoElement = null;
		}
		this.backgroundSeekPromise = null;

		try {
			// Check for video wallpaper first
			if (isVideoWallpaperSource(wallpaper)) {
				let videoSrc = wallpaper;
				if (wallpaper.startsWith("/") && !wallpaper.startsWith("//")) {
					videoSrc = await getAssetPath(wallpaper.replace(/^\//, ""));
				}

				try {
					const frameSource = new ForwardFrameSource();
					const metadata = await frameSource.initialize(videoSrc);
					this.backgroundForwardFrameSource = frameSource;
					this.backgroundForwardFrameSourceUrl = videoSrc;
					this.backgroundForwardFrameDurationSec = getEffectiveVideoStreamDurationSeconds(
						{
							duration: metadata?.duration,
							streamDuration: metadata?.streamDuration,
						},
					);
					this.backgroundVideoElement = null;
					this.backgroundSeekPromise = null;
					this.lastSyncedBackgroundLoopTimeSec = null;
					this.backgroundSprite = bgCanvas;
					return;
				} catch (error) {
					console.warn(
						"[FrameRenderer] Decoder-backed video wallpaper unavailable during export; falling back to media element sync:",
						error,
					);
				}

				if (!(await this.loadBackgroundMediaElementSource(videoSrc, wallpaper))) {
					throw new Error(`Failed to load video wallpaper: ${wallpaper}`);
				}
				this.backgroundSprite = bgCanvas;
				return;
			}

			// Render background based on type
			if (
				wallpaper.startsWith("file://") ||
				wallpaper.startsWith("data:") ||
				wallpaper.startsWith("/") ||
				wallpaper.startsWith("http")
			) {
				// Image background
				const img = new Image();
				const imageUrl = await this.resolveWallpaperImageUrl(wallpaper);
				// Don't set crossOrigin for same-origin images to avoid CORS taint.
				if (
					imageUrl.startsWith("http") &&
					window.location.origin &&
					!imageUrl.startsWith(window.location.origin)
				) {
					img.crossOrigin = "anonymous";
				}

				await new Promise<void>((resolve, reject) => {
					img.onload = () => resolve();
					img.onerror = (err) => {
						console.error(
							"[FrameRenderer] Failed to load background image:",
							imageUrl,
							err,
						);
						reject(new Error(`Failed to load background image: ${imageUrl}`));
					};
					img.src = imageUrl;
				});

				// Draw the image using cover and center positioning
				const imgAspect = img.width / img.height;
				const canvasAspect = this.config.width / this.config.height;

				let drawWidth, drawHeight, drawX, drawY;

				if (imgAspect > canvasAspect) {
					drawHeight = this.config.height;
					drawWidth = drawHeight * imgAspect;
					drawX = (this.config.width - drawWidth) / 2;
					drawY = 0;
				} else {
					drawWidth = this.config.width;
					drawHeight = drawWidth / imgAspect;
					drawX = 0;
					drawY = (this.config.height - drawHeight) / 2;
				}

				bgCtx.drawImage(img, drawX, drawY, drawWidth, drawHeight);
			} else if (wallpaper.startsWith("#")) {
				bgCtx.fillStyle = wallpaper;
				bgCtx.fillRect(0, 0, this.config.width, this.config.height);
			} else if (
				wallpaper.startsWith("linear-gradient") ||
				wallpaper.startsWith("radial-gradient")
			) {
				const gradientMatch = wallpaper.match(/(linear|radial)-gradient\((.+)\)/);
				if (gradientMatch) {
					const [, type, params] = gradientMatch;
					const parts = params.split(",").map((s) => s.trim());

					let gradient: CanvasGradient;

					if (type === "linear") {
						gradient = bgCtx.createLinearGradient(0, 0, 0, this.config.height);
						parts.forEach((part, index) => {
							if (part.startsWith("to ") || part.includes("deg")) return;

							const colorMatch = part.match(
								/^(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|[a-z]+)/,
							);
							if (colorMatch) {
								const color = colorMatch[1];
								const position = index / (parts.length - 1);
								gradient.addColorStop(position, color);
							}
						});
					} else {
						const cx = this.config.width / 2;
						const cy = this.config.height / 2;
						const radius = Math.max(this.config.width, this.config.height) / 2;
						gradient = bgCtx.createRadialGradient(cx, cy, 0, cx, cy, radius);

						parts.forEach((part, index) => {
							const colorMatch = part.match(
								/^(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|[a-z]+)/,
							);
							if (colorMatch) {
								const color = colorMatch[1];
								const position = index / (parts.length - 1);
								gradient.addColorStop(position, color);
							}
						});
					}

					bgCtx.fillStyle = gradient;
					bgCtx.fillRect(0, 0, this.config.width, this.config.height);
				} else {
					console.warn("[FrameRenderer] Could not parse gradient, using black fallback");
					bgCtx.fillStyle = "#000000";
					bgCtx.fillRect(0, 0, this.config.width, this.config.height);
				}
			} else {
				bgCtx.fillStyle = wallpaper;
				bgCtx.fillRect(0, 0, this.config.width, this.config.height);
			}
		} catch (error) {
			console.error("[FrameRenderer] Error setting up background, using fallback:", error);
			bgCtx.fillStyle = "#000000";
			bgCtx.fillRect(0, 0, this.config.width, this.config.height);
		}

		// Store the background canvas for compositing
		this.backgroundSprite = bgCanvas;
	}

	private drawVideoFrameToBackground(): void {
		const video = this.backgroundVideoElement;
		if (!video) return;

		this.drawBackgroundSourceToCanvas(video, video.videoWidth, video.videoHeight);
	}

	private drawBackgroundSourceToCanvas(
		source: CanvasImageSource,
		sourceWidth: number,
		sourceHeight: number,
	): void {
		const ctx = this.backgroundCtx;
		if (!ctx) return;

		const w = this.config.width;
		const h = this.config.height;
		const safeSourceWidth = Math.max(1, sourceWidth);
		const safeSourceHeight = Math.max(1, sourceHeight);
		const videoAspect = safeSourceWidth / safeSourceHeight;
		const canvasAspect = w / h;

		let drawWidth: number, drawHeight: number, drawX: number, drawY: number;
		if (videoAspect > canvasAspect) {
			drawHeight = h;
			drawWidth = drawHeight * videoAspect;
			drawX = (w - drawWidth) / 2;
			drawY = 0;
		} else {
			drawWidth = w;
			drawHeight = drawWidth / videoAspect;
			drawX = 0;
			drawY = (h - drawHeight) / 2;
		}

		ctx.clearRect(0, 0, w, h);
		ctx.drawImage(source, drawX, drawY, drawWidth, drawHeight);
	}

	private closeBackgroundDecodedFrame(): void {
		if (!this.backgroundDecodedFrame) {
			return;
		}

		this.backgroundDecodedFrame.close();
		this.backgroundDecodedFrame = null;
	}

	private async restartBackgroundForwardFrameSource(): Promise<void> {
		const sourceUrl = this.backgroundForwardFrameSourceUrl;
		if (!sourceUrl) {
			return;
		}

		const nextSource = new ForwardFrameSource();
		const metadata = await nextSource.initialize(sourceUrl);
		const previousSource = this.backgroundForwardFrameSource;

		this.backgroundForwardFrameSource = nextSource;
		const effectiveDuration = getEffectiveVideoStreamDurationSeconds({
			duration: metadata?.duration,
			streamDuration: metadata?.streamDuration,
		});
		this.backgroundForwardFrameDurationSec =
			Number.isFinite(effectiveDuration) && effectiveDuration > 0 ? effectiveDuration : null;
		this.lastSyncedBackgroundLoopTimeSec = null;

		previousSource?.cancel();
		void previousSource?.destroy();
	}

	private async syncBackgroundFrame(timeSeconds: number): Promise<void> {
		if (this.backgroundForwardFrameSource) {
			const duration = this.backgroundForwardFrameDurationSec;
			const shouldLoop = Number.isFinite(duration) && (duration ?? 0) > 0;
			let normalizedTargetTime = shouldLoop
				? ((timeSeconds % duration!) + duration!) % duration!
				: Math.max(0, timeSeconds);

			if (
				shouldLoop &&
				this.lastSyncedBackgroundLoopTimeSec !== null &&
				normalizedTargetTime + 0.001 < this.lastSyncedBackgroundLoopTimeSec
			) {
				try {
					await this.restartBackgroundForwardFrameSource();
				} catch (error) {
					console.warn(
						"[FrameRenderer] Unable to restart looping video wallpaper decoder during export:",
						error,
					);
				}
			}

			let decodedFrame: VideoFrame | null = null;
			try {
				decodedFrame =
					await this.backgroundForwardFrameSource.getFrameAtTime(normalizedTargetTime);
			} catch (error) {
				console.warn(
					"[FrameRenderer] Decoder-backed video wallpaper failed during export; falling back to media element sync:",
					error,
				);
				if (await this.fallbackBackgroundForwardFrameSourceToMediaElement()) {
					await this.syncBackgroundFrame(timeSeconds);
				}
				return;
			}
			const resolvedDecodedDuration =
				this.backgroundForwardFrameSource.getResolvedDurationSec();
			if (
				shouldLoop &&
				this.backgroundForwardFrameSource.hasReachedEndOfStream() &&
				Number.isFinite(resolvedDecodedDuration) &&
				(resolvedDecodedDuration ?? 0) > 0 &&
				normalizedTargetTime > (resolvedDecodedDuration ?? 0) + 0.001
			) {
				this.backgroundForwardFrameDurationSec = resolvedDecodedDuration ?? null;
				this.closeBackgroundDecodedFrame();
				try {
					await this.restartBackgroundForwardFrameSource();
					normalizedTargetTime =
						((timeSeconds % resolvedDecodedDuration!) + resolvedDecodedDuration!) %
						resolvedDecodedDuration!;
					const restartedFrame =
						await this.backgroundForwardFrameSource.getFrameAtTime(
							normalizedTargetTime,
						);
					this.backgroundDecodedFrame = restartedFrame;
					if (restartedFrame) {
						this.lastSyncedBackgroundLoopTimeSec = normalizedTargetTime;
						this.drawBackgroundSourceToCanvas(
							restartedFrame,
							restartedFrame.displayWidth,
							restartedFrame.displayHeight,
						);
					}
					return;
				} catch (error) {
					console.warn(
						"[FrameRenderer] Unable to wrap looping video wallpaper at decoded EOF during export:",
						error,
					);
					if (await this.fallbackBackgroundForwardFrameSourceToMediaElement()) {
						await this.syncBackgroundFrame(timeSeconds);
					}
					return;
				}
			}
			this.closeBackgroundDecodedFrame();
			this.backgroundDecodedFrame = decodedFrame;
			if (decodedFrame) {
				this.lastSyncedBackgroundLoopTimeSec = normalizedTargetTime;
				this.drawBackgroundSourceToCanvas(
					decodedFrame,
					decodedFrame.displayWidth,
					decodedFrame.displayHeight,
				);
			}
			return;
		}

		await this.syncBackgroundVideo(timeSeconds);
	}

	private async fallbackBackgroundForwardFrameSourceToMediaElement(): Promise<boolean> {
		const sourceUrl = this.backgroundForwardFrameSourceUrl;
		this.backgroundForwardFrameSource?.cancel();
		void this.backgroundForwardFrameSource?.destroy();
		this.backgroundForwardFrameSource = null;
		this.backgroundForwardFrameSourceUrl = null;
		this.backgroundForwardFrameDurationSec = null;
		this.closeBackgroundDecodedFrame();
		this.lastSyncedBackgroundLoopTimeSec = null;

		return sourceUrl ? this.loadBackgroundMediaElementSource(sourceUrl, sourceUrl) : false;
	}

	private async loadBackgroundMediaElementSource(
		videoSrc: string,
		errorLabel: string,
	): Promise<boolean> {
		if (this.backgroundVideoElement) {
			try {
				this.backgroundVideoElement.pause();
				this.backgroundVideoElement.src = "";
				this.backgroundVideoElement.load();
			} catch {
				// Ignore media element teardown errors during export fallback.
			}
			this.backgroundVideoElement = null;
		}
		this.backgroundSeekPromise = null;
		this.cleanupBackgroundSource?.();
		this.cleanupBackgroundSource = null;

		let backgroundSource: Awaited<ReturnType<typeof resolveMediaElementSource>>;
		try {
			backgroundSource = await resolveMediaElementSource(videoSrc);
		} catch (error) {
			console.warn(
				"[FrameRenderer] Unable to resolve video wallpaper fallback source:",
				error,
			);
			return false;
		}
		this.cleanupBackgroundSource = backgroundSource.revoke;

		const video = document.createElement("video");
		video.muted = true;
		video.loop = true;
		video.playsInline = true;
		video.preload = "auto";
		video.src = backgroundSource.src;
		video.load();

		const ready = await new Promise<boolean>((resolve) => {
			let settled = false;
			let timeoutId: ReturnType<typeof setTimeout> | null = null;

			function cleanup() {
				if (timeoutId !== null) {
					clearTimeout(timeoutId);
				}
				video.removeEventListener("loadeddata", onReady);
				video.removeEventListener("canplay", onReady);
				video.removeEventListener("error", onError);
			}

			function settle(value: boolean) {
				if (settled) {
					return;
				}
				settled = true;
				cleanup();
				resolve(value);
			}
			function onReady() {
				if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
					return;
				}
				settle(true);
			}
			function onError() {
				settle(false);
			}

			video.addEventListener("loadeddata", onReady);
			video.addEventListener("canplay", onReady);
			video.addEventListener("error", onError);
			timeoutId = setTimeout(() => {
				console.warn(
					`[FrameRenderer] Video wallpaper media element fallback did not become ready within ${BACKGROUND_MEDIA_ELEMENT_READY_TIMEOUT_MS}ms`,
				);
				settle(false);
			}, BACKGROUND_MEDIA_ELEMENT_READY_TIMEOUT_MS);
			onReady();
		});

		if (!ready) {
			console.warn(`[FrameRenderer] Failed to load video wallpaper: ${errorLabel}`);
			try {
				video.pause();
				video.src = "";
				video.load();
			} catch {
				// Ignore media element teardown errors on failed fallback.
			}
			backgroundSource.revoke();
			if (this.cleanupBackgroundSource === backgroundSource.revoke) {
				this.cleanupBackgroundSource = null;
			}
			return false;
		}

		this.backgroundVideoElement = video;
		this.lastSyncedBackgroundLoopTimeSec = null;
		this.drawVideoFrameToBackground();
		return true;
	}

	private async syncBackgroundVideo(timeSeconds: number): Promise<void> {
		const video = this.backgroundVideoElement;
		if (!video) return;

		if (video.duration && Number.isFinite(video.duration)) {
			const targetTime = timeSeconds % video.duration;
			if (Math.abs(video.currentTime - targetTime) > 0.01) {
				if (this.backgroundSeekPromise) {
					await this.backgroundSeekPromise;
				}

				this.backgroundSeekPromise = new Promise<void>((resolve) => {
					let settled = false;
					let fallbackTimeout: number | null = null;
					let animationFrameRequestId: number | null = null;
					let videoFrameRequestId: number | null = null;

					const finish = () => {
						if (settled) {
							return;
						}
						settled = true;
						cleanup();
						resolve();
					};

					const waitForPresentedFrame = () => {
						const requestVideoFrameCallback = (
							video as HTMLVideoElement & {
								requestVideoFrameCallback?: (
									callback: (
										now: DOMHighResTimeStamp,
										metadata: VideoFrameCallbackMetadata,
									) => void,
								) => number;
								cancelVideoFrameCallback?: (handle: number) => void;
							}
						).requestVideoFrameCallback;

						animationFrameRequestId = requestAnimationFrame(() => {
							animationFrameRequestId = null;
							finish();
						});

						if (typeof requestVideoFrameCallback === "function") {
							videoFrameRequestId = requestVideoFrameCallback.call(video, () => {
								videoFrameRequestId = null;
								finish();
							});
						}
					};

					const handleMediaReady = () => {
						if (
							!video.seeking &&
							Math.abs(video.currentTime - targetTime) <= 0.01 &&
							video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
						) {
							waitForPresentedFrame();
						}
					};

					const cleanup = () => {
						video.removeEventListener("seeked", waitForPresentedFrame);
						video.removeEventListener("loadeddata", handleMediaReady);
						video.removeEventListener("canplay", handleMediaReady);
						video.removeEventListener("error", finish);
						if (animationFrameRequestId !== null) {
							cancelAnimationFrame(animationFrameRequestId);
							animationFrameRequestId = null;
						}
						if (
							videoFrameRequestId !== null &&
							typeof (
								video as HTMLVideoElement & {
									cancelVideoFrameCallback?: (handle: number) => void;
								}
							).cancelVideoFrameCallback === "function"
						) {
							(
								video as HTMLVideoElement & {
									cancelVideoFrameCallback: (handle: number) => void;
								}
							).cancelVideoFrameCallback(videoFrameRequestId);
							videoFrameRequestId = null;
						}
						if (fallbackTimeout !== null) {
							window.clearTimeout(fallbackTimeout);
						}
					};

					video.addEventListener("seeked", waitForPresentedFrame, { once: true });
					video.addEventListener("loadeddata", handleMediaReady, { once: true });
					video.addEventListener("canplay", handleMediaReady, { once: true });
					video.addEventListener("error", finish, { once: true });

					fallbackTimeout = window.setTimeout(() => {
						finish();
					}, 50);

					try {
						video.currentTime = targetTime;
					} catch {
						finish();
						return;
					}

					if (
						!video.seeking &&
						Math.abs(video.currentTime - targetTime) <= 0.001 &&
						video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
					) {
						waitForPresentedFrame();
					}
				});

				try {
					await this.backgroundSeekPromise;
				} finally {
					this.backgroundSeekPromise = null;
				}
			}
		}
		this.drawVideoFrameToBackground();
	}

	private async resolveWallpaperImageUrl(wallpaper: string): Promise<string> {
		if (
			wallpaper.startsWith("file://") ||
			wallpaper.startsWith("data:") ||
			wallpaper.startsWith("http")
		) {
			return wallpaper;
		}

		const resolved = await getAssetPath(wallpaper.replace(/^\/+/, ""));
		if (resolved.startsWith("/") && window.location.protocol.startsWith("http")) {
			return `${window.location.origin}${resolved}`;
		}

		return resolved;
	}

	private async resolveWallpaperForExport(wallpaper: string): Promise<string> {
		if (!wallpaper) {
			return wallpaper;
		}

		if (isVideoWallpaperSource(wallpaper)) {
			return getExportableVideoUrl(wallpaper);
		}

		if (
			wallpaper.startsWith("#") ||
			wallpaper.startsWith("linear-gradient") ||
			wallpaper.startsWith("radial-gradient")
		) {
			return wallpaper;
		}

		const looksLikeAbsoluteFilePath =
			wallpaper.startsWith("/") &&
			!wallpaper.startsWith("//") &&
			!wallpaper.startsWith("/wallpapers/") &&
			!wallpaper.startsWith("/app-icons/");

		const wallpaperAsset = looksLikeAbsoluteFilePath
			? `file://${encodeURI(wallpaper)}`
			: wallpaper;

		return getRenderableAssetUrl(wallpaperAsset);
	}

	async renderFrame(
		videoFrame: VideoFrame | null,
		timestamp: number,
		cursorTimestamp = timestamp,
		_frameDurationUs?: number,
		backgroundTimelineTimestamp = timestamp,
	): Promise<void> {
		if (!this.app || !this.videoContainer || !this.cameraContainer || !this.compositeCtx) {
			throw new Error("Renderer not initialized");
		}

		const frameTimeMs = this.resolveTransitionTimeMs(timestamp, backgroundTimelineTimestamp);
		// Keep the outgoing frame for a cross-dissolve. The composite still holds the
		// *previous* frame here, one frame before the dissolve window opens, and this
		// is the last moment it can be captured - the next frame is already the
		// incoming clip.
		this.captureCrossfadeHold(frameTimeMs);

		this.cameraContainer.visible = videoFrame !== null;
		if (!videoFrame) {
			this.updateAnimationState(backgroundTimelineTimestamp / 1000, cursorTimestamp / 1000);
			if (this.backgroundForwardFrameSource || this.backgroundVideoElement) {
				await this.syncBackgroundFrame(backgroundTimelineTimestamp / 1_000_000);
			}
			this.app.renderer.render(this.app.stage);
			this.compositeWithShadows();
			// A frame with no video (a decoder gap or empty timeline space) still
			// belongs to the timeline, so the fade has to be painted for it too.
			this.paintClipTransition(frameTimeMs);
			return;
		}

		// Keep the video layer identical with and without a label. For fixed layouts,
		// draw the VideoFrame directly instead of uploading it to a second renderer.
		const useCanvas = !this.config.zoomRegions.length && !this.config.cursorTelemetry?.length;
		if (useCanvas && !this.staticVideoLayer) {
			const canvas = document.createElement("canvas");
			canvas.width = this.config.width;
			canvas.height = this.config.height;
			this.staticVideoLayer = canvas.getContext("2d", { willReadFrequently: true });
		}
		if (this.staticVideoLayer) {
			if (!this.layoutCache) this.updateLayout();
		} else if (!this.videoSprite) {
			const texture = Texture.from(videoFrame as unknown as PixiTextureInput);
			this.videoSprite = new Sprite(texture);
			this.videoTextureSource = texture.source as unknown as VideoTextureSource;
			this.videoContainer.addChild(this.videoSprite);
			if (this.cursorOverlay && this.cursorContainer) {
				this.cursorContainer.addChild(this.cursorOverlay.container);
			}
		} else {
			this.videoTextureSource ??= this.videoSprite.texture
				.source as unknown as VideoTextureSource;
			this.videoTextureSource.resource = videoFrame;
			this.videoTextureSource.update();
		}

		// Apply layout
		if (!this.staticVideoLayer) this.updateLayout();
		const layoutCache = this.layoutCache;
		if (!layoutCache) {
			return;
		}

		// Sync video wallpaper frame
		if (this.backgroundForwardFrameSource || this.backgroundVideoElement) {
			await this.syncBackgroundFrame(Math.max(0, backgroundTimelineTimestamp / 1_000_000));
		}

		const timeMs = this.config.timelineEffects
			? backgroundTimelineTimestamp / 1000
			: timestamp / 1000;
		const cursorTimeMs = cursorTimestamp / 1000;

		const TICKS_PER_FRAME = 1;

		for (let i = 0; i < TICKS_PER_FRAME; i++) {
			this.updateAnimationState(timeMs, cursorTimeMs);
		}

		if (this.cursorOverlay) {
			this.cursorOverlay.update(
				this.config.cursorTelemetry ?? [],
				cursorTimeMs,
				layoutCache.maskRect,
				this.config.showCursor ?? true,
				false,
				this.animationState.appliedScale,
			);
		}
		applyZoomTransform({
			cameraContainer: this.cameraContainer,
			zoomBlurFilter: this.zoomBlurFilter,
			motionBlurFilter: this.motionBlurFilter,
			stageSize: layoutCache.stageSize,
			baseMask: layoutCache.maskRect,
			zoomScale: this.animationState.scale,
			zoomProgress: this.animationState.progress,
			focusX: this.animationState.focusX,
			focusY: this.animationState.focusY,
			isPlaying: true,
			motionBlurAmount: this.config.zoomMotionBlur ?? 0,
			motionBlurTuning: this.config.zoomMotionBlurTuning,
			transformOverride: {
				scale: this.animationState.appliedScale,
				x: this.animationState.x,
				y: this.animationState.y,
			},
			motionBlurState: this.motionBlurState,
			frameTimeMs: timeMs,
		});

		if (this.staticVideoLayer) {
			const ctx = this.staticVideoLayer;
			const { x, y, width, height, sourceCrop } = layoutCache.maskRect;
			ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
			ctx.save();
			try {
				ctx.beginPath();
				drawSquircleOnCanvas(ctx, {
					x,
					y,
					width,
					height,
					radius: scalePreviewBorderRadius(width, height, this.config.borderRadius ?? 0),
				});
				ctx.clip();
				ctx.drawImage(
					videoFrame,
					sourceCrop.x * videoFrame.displayWidth,
					sourceCrop.y * videoFrame.displayHeight,
					sourceCrop.width * videoFrame.displayWidth,
					sourceCrop.height * videoFrame.displayHeight,
					x,
					y,
					width,
					height,
				);
			} finally {
				ctx.restore();
			}
			this.compositeWithShadows(ctx.canvas);
		} else {
			this.app.renderer.render(this.app.stage);
			this.compositeWithShadows();
		}

		// Draw device frame overlay on top of video content

		// Render annotations on top if present
		if (
			this.config.annotationRegions &&
			this.config.annotationRegions.length > 0 &&
			this.compositeCtx
		) {
			// Calculate scale factor based on export vs preview dimensions
			const scaleX = this.config.width / BASE_PREVIEW_WIDTH;
			const scaleY = this.config.height / BASE_PREVIEW_HEIGHT;
			const scaleFactor = (scaleX + scaleY) / 2;

			await renderAnnotations(
				this.compositeCtx,
				this.config.annotationRegions,
				this.config.width,
				this.config.height,
				timeMs,
				scaleFactor,
				undefined,
				{
					scale: this.animationState.appliedScale,
					x: this.animationState.x,
					y: this.animationState.y,
				},
				this.layoutCache?.maskRect,
			);
		}

		if (
			this.config.autoCaptions &&
			this.config.autoCaptions.length > 0 &&
			this.config.autoCaptionSettings &&
			this.compositeCtx
		) {
			renderCaptions(
				this.compositeCtx,
				this.config.autoCaptions,
				this.config.autoCaptionSettings,
				this.config.width,
				this.config.height,
				timestamp / 1000,
				this.captionLayoutCache,
			);
		}

		// Key badge last so it stays legible above captions and annotations, and
		// driven by the source timeline like the cursor overlay.
		if (this.compositeCtx && (this.config.keycastEvents?.length ?? 0) > 0) {
			renderKeycastBadge(this.compositeCtx, {
				events: this.config.keycastEvents ?? [],
				settings: normalizeKeycastSettings(this.config.keycastSettings ?? {}),
				width: this.config.width,
				height: this.config.height,
				timeMs: cursorTimeMs,
				isMac: detectMacPlatform(),
			});
		}

		// Recording label is static, so it is drawn last to stay readable.
		if (this.compositeCtx && this.config.recordingLabelText) {
			paintRecordingLabel(this.compositeCtx, {
				text: this.config.recordingLabelText,
				width: this.config.width,
				height: this.config.height,
			});
		}

		// A fade between two cut clips covers the whole frame, so it is the last
		// layer: one black rectangle whose alpha the frame loop moves. It is driven
		// by the PROJECT timeline clock (the clip regions' clock), never by the
		// source clock, which drifts as soon as anything is trimmed or sped up.
		this.paintClipTransition(timeMs);
	}

	/** The clock the clip regions are expressed in: the project timeline. */
	private resolveTransitionTimeMs(
		timestamp: number,
		backgroundTimelineTimestamp: number,
	): number {
		return resolveTransitionClockMs({
			timelineEffects: Boolean(this.config.timelineEffects),
			sourceTimestampUs: timestamp,
			timelineTimestampUs: backgroundTimelineTimestamp,
		});
	}

	/**
	 * Mean luma (0-255) of the composited frame, for export diagnostics.
	 *
	 * The same measurement the modern renderer reports, so a machine whose GPU
	 * path draws nothing can be told apart from a healthy one on either pipeline.
	 */
	sampleCompositeLuma(): number | null {
		const ctx = this.compositeCtx;
		if (!ctx) {
			return null;
		}
		if (this.config.recordingLabelText?.trim()) return sampleVideoAboveLabel(ctx.canvas);

		try {
			const probe = document.createElement("canvas");
			probe.width = 32;
			probe.height = 18;
			const probeCtx = probe.getContext("2d");
			if (!probeCtx) {
				return null;
			}

			probeCtx.drawImage(ctx.canvas, 0, 0, probe.width, probe.height);
			const { data } = probeCtx.getImageData(0, 0, probe.width, probe.height);
			let total = 0;
			let count = 0;
			for (let index = 0; index + 2 < data.length; index += 4) {
				total += data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114;
				count += 1;
			}

			return count > 0 ? total / count : null;
		} catch {
			return null;
		}
	}

	/** Black coverage for the automatic fade at a clip boundary, if any. */
	private paintClipTransition(timeMs: number): void {
		const settings = this.config.clipTransitionSettings;
		if (!this.compositeCtx || !settings || settings.kind === "none") {
			return;
		}

		if (this.transitionWindows.length === 0) {
			this.transitionWindows = prepareClipTransitionWindows(
				this.config.clipRegions ?? [],
				settings,
			);
		}

		// A cross-dissolve dissolves the incoming picture over the held outgoing one.
		// When that frame could not be captured (a seek lands inside the window, or
		// the very first rendered frame) the fade below is the safe fallback: it never
		// leaves the frame empty.
		if (settings.kind === "crossfade") {
			const window = findActiveTransitionWindow(timeMs, this.transitionWindows);
			if (window && this.crossfadeHold && this.crossfadeHoldKey === this.windowKey(window)) {
				const ctx = this.compositeCtx;
				ctx.save();
				ctx.globalAlpha = 1 - clipTransitionMixProgress(timeMs, window);
				ctx.drawImage(this.crossfadeHold, 0, 0, this.config.width, this.config.height);
				ctx.restore();
				return;
			}
		}

		paintClipTransitionCoverage(this.compositeCtx, {
			timeMs,
			windows: this.transitionWindows,
			width: this.config.width,
			height: this.config.height,
		});
	}

	/** Stable identity for a dissolve window, used to match it with its held frame. */
	private windowKey(window: ClipTransitionWindow): string {
		return `${window.boundaryMs}`;
	}

	/**
	 * Copies the composited frame just before a dissolve window opens.
	 *
	 * The renderer composites into one canvas, so the outgoing picture is destroyed
	 * by the next frame. Capturing it one frame early is what makes the same
	 * dissolve the modern pipeline renders possible here too, without a second
	 * decoder; it costs a single canvas copy per cut.
	 */
	private captureCrossfadeHold(timeMs: number): void {
		const settings = this.config.clipTransitionSettings;
		const ctx = this.compositeCtx;
		if (!ctx || !settings || settings.kind !== "crossfade") {
			return;
		}

		if (this.transitionWindows.length === 0) {
			this.transitionWindows = prepareClipTransitionWindows(
				this.config.clipRegions ?? [],
				settings,
			);
		}

		const frameMs = 1000 / Math.max(1, this.config.frameRate ?? 30);
		const upcoming = this.transitionWindows.find(
			(window) =>
				this.crossfadeHoldKey !== this.windowKey(window) &&
				timeMs <= window.startMs &&
				timeMs >= window.startMs - frameMs * 1.5,
		);
		if (!upcoming) {
			// Past every window: release the held frame so it cannot leak into a later
			// cut that has its own.
			if (
				this.crossfadeHold &&
				timeMs > Math.max(...this.transitionWindows.map((window) => window.endMs))
			) {
				this.crossfadeHold = null;
				this.crossfadeHoldKey = null;
			}
			return;
		}

		const hold = document.createElement("canvas");
		hold.width = this.config.width;
		hold.height = this.config.height;
		const holdCtx = hold.getContext("2d");
		if (!holdCtx) {
			return;
		}

		holdCtx.drawImage(ctx.canvas, 0, 0, hold.width, hold.height);
		this.crossfadeHold = hold;
		this.crossfadeHoldKey = this.windowKey(upcoming);
	}

	private updateLayout(): void {
		if (
			!this.app ||
			(!this.videoSprite && !this.staticVideoLayer) ||
			!this.maskGraphics ||
			!this.videoContainer
		)
			return;

		const {
			width,
			height,
			cropRegion,
			borderRadius = 0,
			padding = 0,
			videoWidth,
			videoHeight,
		} = this.config;

		const layout = computePaddedLayout({
			width,
			height,
			padding,
			frameInsets: null,
			cropRegion,
			videoWidth,
			videoHeight,
		});

		this.videoSprite?.scale.set(layout.scale);
		this.videoSprite?.position.set(layout.spriteX, layout.spriteY);

		this.videoContainer.position.set(0, 0);

		const scaledBorderRadius = scalePreviewBorderRadius(
			layout.croppedDisplayWidth,
			layout.croppedDisplayHeight,
			borderRadius,
		);

		this.maskGraphics.clear();
		drawSquircleOnGraphics(this.maskGraphics, {
			x: layout.centerOffsetX,
			y: layout.centerOffsetY,
			width: layout.croppedDisplayWidth,
			height: layout.croppedDisplayHeight,
			radius: scaledBorderRadius,
		});
		this.maskGraphics.fill({ color: 0xffffff });

		// Cache layout info
		this.layoutCache = {
			stageSize: { width, height },
			videoSize: {
				width: videoWidth * cropRegion.width,
				height: videoHeight * cropRegion.height,
			},
			baseScale: layout.scale,
			baseOffset: { x: layout.spriteX, y: layout.spriteY },
			maskRect: {
				x: layout.centerOffsetX,
				y: layout.centerOffsetY,
				width: layout.croppedDisplayWidth,
				height: layout.croppedDisplayHeight,
				sourceCrop: cropRegion,
			},
		};
	}

	/** Advance the export camera from the shared scene target at this media time. */
	private updateAnimationState(timeMs: number, cursorTimeMs = timeMs): number {
		if (!this.cameraContainer || !this.layoutCache) return 0;

		const target = resolveSceneZoomTarget({
			zoomRegions: this.config.zoomRegions,
			timeMs,
			cursorTimeMs,
			connectZooms: this.config.connectZooms,
			zoomInDurationMs: this.config.zoomInDurationMs,
			zoomOutDurationMs: this.config.zoomOutDurationMs,
			zoomClassicMode: this.config.zoomClassicMode,
			cursorTelemetry: this.config.cursorTelemetry,
			cursorFollowCamera: this.cursorFollowCamera,
		});

		const state = this.animationState;

		const prevScale = state.appliedScale;
		const prevX = state.x;
		const prevY = state.y;

		state.scale = target.scale;
		state.focusX = target.focus.cx;
		state.focusY = target.focus.cy;
		state.progress = target.progress;

		const projectedTransform = computeZoomTransform({
			stageSize: this.layoutCache.stageSize,
			baseMask: this.layoutCache.maskRect,
			zoomScale: state.scale,
			zoomProgress: state.progress,
			focusX: state.focusX,
			focusY: state.focusY,
		});

		// Spring-driven zoom animation for export — use content time, not wall-clock,
		// so the spring advances at the same rate as the video regardless of render speed.
		const deltaMs =
			this.lastContentTimeMs !== null ? timeMs - this.lastContentTimeMs : 1000 / 60;
		this.lastContentTimeMs = timeMs;

		const zoomSpringConfig = getZoomSpringConfig(this.config.zoomSmoothness, {
			stiffnessMultiplier: this.config.cameraSpringStiffnessMultiplier,
			dampingMultiplier: this.config.cameraSpringDampingMultiplier,
			massMultiplier: this.config.cameraSpringMassMultiplier,
		});

		if (this.config.zoomClassicMode) {
			state.appliedScale = projectedTransform.scale;
			state.x = projectedTransform.x;
			state.y = projectedTransform.y;
			resetSpringState(this.springScale, state.appliedScale);
			resetSpringState(this.springX, state.x);
			resetSpringState(this.springY, state.y);
		} else {
			state.appliedScale = stepSpringValue(
				this.springScale,
				projectedTransform.scale,
				deltaMs,
				zoomSpringConfig,
			);
			state.x = stepSpringValue(
				this.springX,
				projectedTransform.x,
				deltaMs,
				zoomSpringConfig,
			);
			state.y = stepSpringValue(
				this.springY,
				projectedTransform.y,
				deltaMs,
				zoomSpringConfig,
			);
		}

		return Math.max(
			Math.abs(state.appliedScale - prevScale),
			Math.abs(state.x - prevX) / Math.max(1, this.layoutCache.stageSize.width),
			Math.abs(state.y - prevY) / Math.max(1, this.layoutCache.stageSize.height),
		);
	}

	private compositeWithShadows(layer?: HTMLCanvasElement): void {
		if (!this.compositeCanvas || !this.compositeCtx || !this.app) return;

		const videoCanvas = layer ?? (this.app.canvas as HTMLCanvasElement);
		const ctx = this.compositeCtx;
		const w = this.compositeCanvas.width;
		const h = this.compositeCanvas.height;
		const sceneEffects = getSceneEffectMetrics({
			viewportWidth: w,
			backgroundBlur: this.config.backgroundBlur,
			shadowIntensity: this.config.showShadow ? this.config.shadowIntensity : 0,
		});

		// Clear composite canvas
		ctx.clearRect(0, 0, w, h);
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = "high";

		// Step 1: Draw background layer (with optional blur, not affected by zoom)
		if (this.backgroundSprite) {
			const bgCanvas = this.backgroundSprite;

			if (sceneEffects.backgroundBlurPx > 0) {
				ctx.save();
				const overscan = sceneEffects.backgroundOverscanPx;
				ctx.filter = `blur(${sceneEffects.backgroundBlurPx}px)`;
				ctx.drawImage(bgCanvas, -overscan, -overscan, w + overscan * 2, h + overscan * 2);
				ctx.restore();
			} else {
				ctx.drawImage(bgCanvas, 0, 0, w, h);
			}
		} else {
			console.warn("[FrameRenderer] No background sprite found during compositing!");
		}

		// Draw video layer with shadows on top of background
		if (
			this.config.showShadow &&
			this.config.shadowIntensity > 0 &&
			this.shadowCanvas &&
			this.shadowCtx
		) {
			const shadowCtx = this.shadowCtx;
			shadowCtx.clearRect(0, 0, w, h);
			shadowCtx.imageSmoothingEnabled = true;
			shadowCtx.imageSmoothingQuality = "high";
			shadowCtx.save();

			shadowCtx.filter = sceneEffects.shadowFilter;
			shadowCtx.drawImage(videoCanvas, 0, 0, w, h);
			shadowCtx.restore();
			ctx.drawImage(this.shadowCanvas, 0, 0, w, h);
		} else {
			ctx.drawImage(videoCanvas, 0, 0, w, h);
		}
	}

	getCanvas(): HTMLCanvasElement {
		if (!this.compositeCanvas) {
			throw new Error("Renderer not initialized");
		}
		return this.compositeCanvas;
	}

	destroy(): void {
		this.captionLayoutCache = createCaptionLayoutCache();
		if (this.videoSprite) {
			const videoTexture = this.videoSprite.texture;
			this.videoSprite.destroy({ texture: false, textureSource: false });
			videoTexture?.destroy(true);
			this.videoSprite = null;
			this.videoTextureSource = null;
		}
		this.backgroundSprite = null;
		if (this.app) {
			destroyPixiApplication(this.app, "legacy export renderer");
			this.app = null;
		}
		this.zoomBlurFilter?.destroy();
		this.motionBlurFilter?.destroy();
		this.cameraContainer = null;
		this.videoEffectsContainer = null;
		this.videoContainer = null;
		this.maskGraphics = null;
		this.zoomBlurFilter = null;
		this.motionBlurFilter = null;
		if (this.cursorOverlay) {
			this.cursorOverlay.destroy();
			this.cursorOverlay = null;
		}
		this.shadowCanvas = null;
		this.shadowCtx = null;
		this.compositeCanvas = null;
		this.staticVideoLayer = null;
		this.compositeCtx = null;
		this.backgroundCtx = null;
		this.closeBackgroundDecodedFrame();
		this.backgroundForwardFrameSource?.cancel();
		void this.backgroundForwardFrameSource?.destroy();
		this.backgroundForwardFrameSource = null;
		this.backgroundForwardFrameSourceUrl = null;
		this.backgroundForwardFrameDurationSec = null;
		this.lastSyncedBackgroundLoopTimeSec = null;
		if (this.backgroundVideoElement) {
			this.backgroundVideoElement.pause();
			this.backgroundVideoElement.src = "";
			this.backgroundVideoElement.load();
			this.backgroundVideoElement = null;
		}
		this.cleanupBackgroundSource?.();
		this.cleanupBackgroundSource = null;
	}
}
