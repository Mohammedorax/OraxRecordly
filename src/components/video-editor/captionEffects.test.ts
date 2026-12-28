import { describe, expect, it, vi } from "vitest";
import { captionFace, captionWordCss, paintCaptionWord } from "./captionEffects";
import { applyCaptionPreset, CAPTION_PRESETS, getCaptionDisplayText } from "./captionPresets";
import { normalizeProjectEditor } from "./projectPersistence";
import { DEFAULT_AUTO_CAPTION_SETTINGS } from "./types";

describe("caption styles", () => {
	it("round trips each preset and paints Arabic and English consistently", () => {
		expect(new Set(CAPTION_PRESETS.map((p) => p.id)).size).toBe(47);
		for (const p of CAPTION_PRESETS) {
			const settings = applyCaptionPreset(
				{ ...DEFAULT_AUTO_CAPTION_SETTINGS, enabled: true, language: "ar" },
				p.id,
			);
			const restored = normalizeProjectEditor(
				JSON.parse(JSON.stringify({ autoCaptionSettings: settings })),
			).autoCaptionSettings;
			expect(restored).toMatchObject({
				style: p.id,
				language: "ar",
				enabled: true,
				...p.settings,
			});
			expect(captionFace(restored).css(30)).toContain("30px");
			for (const state of ["active", "spoken", "upcoming"] as const) {
				const ctx = {
					translate: vi.fn(),
					rotate: vi.fn(),
					scale: vi.fn(),
					fillRect: vi.fn(),
					strokeText: vi.fn(),
					fillText: vi.fn(),
				} as unknown as CanvasRenderingContext2D;
				const css = captionWordCss(restored, true, state);
				paintCaptionWord(ctx, restored, true, state, "مرحبا Hello", 160, 30);
				if (css.opacity === 0) expect(ctx.fillText).not.toHaveBeenCalled();
				else {
					expect(ctx.fillStyle).toEqual(css.color);
					expect(ctx.fillText).toHaveBeenCalledWith(
						getCaptionDisplayText("مرحبا Hello", p.id),
						-80,
						0,
					);
				}
			}
		}
	});
	it("keeps legacy captions unchanged, rejects unknown styles, and shows untimed words", () => {
		expect(captionWordCss(DEFAULT_AUTO_CAPTION_SETTINGS, true, "active")).toEqual({});
		expect(
			normalizeProjectEditor(JSON.parse('{"autoCaptionSettings":{"style":"unknown"}}'))
				.autoCaptionSettings.style,
		).toBeUndefined();
		expect(
			captionWordCss(
				applyCaptionPreset(DEFAULT_AUTO_CAPTION_SETTINGS, "reveal"),
				false,
				"upcoming",
			).opacity,
		).toBe(1);
	});
});
