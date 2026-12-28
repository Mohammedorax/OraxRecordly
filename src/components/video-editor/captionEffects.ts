import type { CSSProperties } from "react";
import type { CaptionWordState } from "./captionLayout";
import {
	getCaptionDisplayText,
	getCaptionPreset,
	getCaptionWordColor,
	getCaptionWordEffects,
	getCaptionWordOutline,
} from "./captionPresets";
import { CAPTION_FONT_WEIGHT } from "./captionStyle";
import { type AutoCaptionSettings, getDefaultCaptionFontFamily } from "./types";

export function captionFace(s: AutoCaptionSettings) {
	const preset = s.style ? getCaptionPreset(s.style) : null;
	const weight = preset?.fontWeight ?? CAPTION_FONT_WEIGHT;
	const family = preset?.fontFamily || s.fontFamily || getDefaultCaptionFontFamily();
	const italic = preset?.italic;
	return {
		family,
		weight,
		italic,
		css: (size: number) => (italic ? "italic " : "") + weight + " " + size + "px " + family,
	};
}

export function captionAppearance(
	settings: AutoCaptionSettings,
	timed: boolean,
	state: CaptionWordState,
) {
	const style = settings.style;
	if (!style) return null;
	const preset = getCaptionPreset(style);
	const active = timed && state === "active";
	const inactive = timed && state === "upcoming";
	const visual = { isHighlighted: active, isInactive: inactive };
	return {
		effects: getCaptionWordEffects(style, active),
		color: getCaptionWordColor(settings, visual),
		stroke: getCaptionWordOutline(settings, visual),
		background: active ? preset.highlightFill : null,
		hidden: Boolean(preset.revealWords && inactive),
	};
}

export function captionWordCss(
	settings: AutoCaptionSettings,
	timed: boolean,
	state: CaptionWordState,
): CSSProperties {
	const v = captionAppearance(settings, timed, state);
	if (!v) return {};
	return {
		color: v.color,
		backgroundColor: v.background ?? undefined,
		opacity: v.hidden ? 0 : 1,
		transform: v.effects.transform,
		textShadow: v.effects.textShadow,
		WebkitTextStroke: v.stroke ? v.stroke + "em black" : undefined,
		paintOrder: "stroke fill",
		textDecoration: v.effects.underlineColor ? "underline" : undefined,
		textDecorationColor: v.effects.underlineColor,
	};
}
export function paintCaptionWord(
	ctx: CanvasRenderingContext2D,
	settings: AutoCaptionSettings,
	timed: boolean,
	state: CaptionWordState,
	text: string,
	width: number,
	size: number,
) {
	const v = captionAppearance(settings, timed, state);
	if (!v) {
		ctx.fillText(text, 0, 0);
		return;
	}
	if (v.hidden) return;
	const { effects: e } = v;
	ctx.translate(width / 2, 0);
	if (e.tiltRad) ctx.rotate(e.tiltRad);
	if (e.scale !== 1) ctx.scale(e.scale, e.scale);
	const x = -width / 2;
	if (v.background) {
		ctx.fillStyle = v.background;
		ctx.fillRect(x, -size * 0.66, width, size * 1.32);
	}
	if (e.underlineColor) {
		ctx.fillStyle = e.underlineColor;
		ctx.fillRect(x, size * 0.52, width, size * 0.065);
	}
	if (e.shadow) {
		ctx.shadowColor = e.shadow.color;
		ctx.shadowBlur = e.shadow.blurEm * size;
		ctx.shadowOffsetX = (e.shadow.offsetXEm ?? 0) * size;
		ctx.shadowOffsetY = (e.shadow.offsetYEm ?? 0) * size;
	}
	ctx.fillStyle = v.color;
	const display = getCaptionDisplayText(text, settings.style);
	if (v.stroke) {
		ctx.strokeStyle = "black";
		ctx.lineJoin = "round";
		ctx.lineWidth = v.stroke * size;
		ctx.strokeText(display, x, 0);
	}
	ctx.fillText(display, x, 0);
}
