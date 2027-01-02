import { captionFace, paintCaptionWord } from "@/components/video-editor/captionEffects";
import {
	buildActiveCaptionLayout,
	type CaptionLayoutCache,
} from "@/components/video-editor/captionLayout";
import {
	getCaptionBackground,
	getCaptionDisplayText,
} from "@/components/video-editor/captionPresets";
import {
	CAPTION_LINE_HEIGHT,
	getCaptionPadding,
	getCaptionScaledFontSize,
	getCaptionScaledRadius,
	getCaptionTextMaxWidth,
	getCaptionWordVisualState,
} from "@/components/video-editor/captionStyle";
import { type AutoCaptionSettings, type CaptionCue } from "@/components/video-editor/types";
import { drawSquircleOnCanvas } from "@/lib/geometry/squircle";

type CanvasCaptionCache = CaptionLayoutCache & {
	fontReady?: Promise<FontFaceSet>;
	fontCount?: number;
	canvasFont?: string;
};

/** Draw the active caption using the same typography and timing as preview. */
export function renderCaptions(
	ctx: CanvasRenderingContext2D,
	cues: CaptionCue[],
	settings: AutoCaptionSettings,
	width: number,
	height: number,
	timeMs: number,
	cache?: CanvasCaptionCache,
) {
	if (!settings.enabled || cues.length === 0) {
		return;
	}

	ctx.save();

	const fontSize = getCaptionScaledFontSize(settings.fontSize, width, settings.maxWidth);
	ctx.font = captionFace(settings).css(fontSize);
	const padding = getCaptionPadding(fontSize);

	// Font loading can change measured widths without changing the caption settings.
	// A new loading cycle replaces fonts.ready, even if it finishes between frames.
	if (cache) {
		const fonts = ctx.canvas?.ownerDocument?.fonts;
		if (
			fonts?.status === "loading" ||
			cache.fontReady !== fonts?.ready ||
			cache.fontCount !== fonts?.size ||
			cache.canvasFont !== ctx.font
		) {
			cache.signature = "";
		}
		cache.fontReady = fonts?.status === "loading" ? undefined : fonts?.ready;
		cache.fontCount = fonts?.size;
		cache.canvasFont = ctx.font;
	}

	const activeCaptionLayout = buildActiveCaptionLayout({
		cache,
		cues,
		timeMs,
		settings,
		maxWidthPx: getCaptionTextMaxWidth(width, settings.maxWidth, fontSize),
		measureText: (text) => ctx.measureText(getCaptionDisplayText(text, settings.style)).width,
	});
	if (!activeCaptionLayout) {
		ctx.restore();
		return;
	}

	const lineHeight = fontSize * CAPTION_LINE_HEIGHT;
	const paddingX = padding.x;
	const paddingY = padding.y;
	const textBlockHeight = activeCaptionLayout.visibleLines.length * lineHeight;
	const boxHeight = textBlockHeight + paddingY * 2;
	const centerX = width / 2;
	const centerY = height - (height * settings.bottomOffset) / 100 - boxHeight / 2;
	const maxMeasuredWidth = activeCaptionLayout.visibleLines.reduce(
		(largest, line) => Math.max(largest, line.width),
		0,
	);
	const boxWidth = Math.min(
		width * (settings.maxWidth / 100) + paddingX * 2,
		maxMeasuredWidth + paddingX * 2,
	);

	ctx.translate(centerX, centerY + activeCaptionLayout.translateY);
	ctx.scale(activeCaptionLayout.scale, activeCaptionLayout.scale);
	ctx.globalAlpha = activeCaptionLayout.opacity;

	ctx.fillStyle = getCaptionBackground(settings);
	drawSquircleOnCanvas(ctx, {
		x: -boxWidth / 2,
		y: -boxHeight / 2,
		width: boxWidth,
		height: boxHeight,
		radius: getCaptionScaledRadius(settings.boxRadius, fontSize),
	});
	ctx.fill();

	ctx.textAlign = "left";
	ctx.textBaseline = "middle";

	activeCaptionLayout.visibleLines.forEach((line, lineIndex) => {
		let cursorX = -line.width / 2;
		const lineY = -boxHeight / 2 + paddingY + lineHeight * lineIndex + lineHeight / 2;

		line.words.forEach((word) => {
			const segmentText = `${word.leadingSpace ? " " : ""}${word.text}`;
			const segmentWidth = ctx.measureText(
				getCaptionDisplayText(segmentText, settings.style),
			).width;
			const visualState = getCaptionWordVisualState(
				activeCaptionLayout.hasWordTimings,
				word.state,
			);

			ctx.save();
			ctx.translate(cursorX, lineY);
			ctx.fillStyle = visualState.isInactive
				? settings.inactiveTextColor
				: settings.textColor;
			ctx.globalAlpha = activeCaptionLayout.opacity * visualState.opacity;
			paintCaptionWord(
				ctx,
				settings,
				activeCaptionLayout.hasWordTimings,
				word.state,
				segmentText,
				segmentWidth,
				fontSize,
			);
			ctx.restore();

			cursorX += segmentWidth;
		});
	});

	ctx.restore();
}
