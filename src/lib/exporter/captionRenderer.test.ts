import { describe, expect, it, vi } from "vitest";
import { createCaptionLayoutCache } from "@/components/video-editor/captionLayout";
import { DEFAULT_AUTO_CAPTION_SETTINGS } from "@/components/video-editor/types";
import { renderCaptions } from "./captionRenderer";

function setup() {
	const fonts = { ready: Promise.resolve(), size: 1, status: "loaded" };
	const measureText = vi.fn((text: string) => ({ width: text.length * 10 }));
	const noop = () => undefined;
	const ctx = new Proxy(
		{ canvas: { ownerDocument: { fonts } }, measureText },
		{
			get(target, key) {
				return Reflect.get(target, key) ?? noop;
			},
		},
	) as unknown as CanvasRenderingContext2D;
	const cache = createCaptionLayoutCache();
	const settings = { ...DEFAULT_AUTO_CAPTION_SETTINGS, enabled: true };
	const cues = Array.from({ length: 20 }, (_, i) => ({
		id: String(i),
		startMs: i * 2000,
		endMs: i * 2000 + 1800,
		text: "hello world",
	}));
	function draw(width = 1280) {
		measureText.mockClear();
		renderCaptions(ctx, cues, settings, width, 720, 500, cache);
		return measureText.mock.calls.length;
	}
	return { draw, fonts, cues, settings };
}

describe("canvas caption geometry", () => {
	it("remeasures only visible words until the text, width or face changes", () => {
		const { draw, cues, settings } = setup();
		const first = draw();
		const warm = draw();
		expect(warm).toBeGreaterThan(0);
		expect(first).toBeGreaterThan(warm * 10);
		cues[0].text = "edited caption";
		expect(draw()).toBeGreaterThan(warm);
		expect(draw(960)).toBeGreaterThan(warm);
		settings.fontFamily = "monospace";
		expect(draw(960)).toBeGreaterThan(warm);
	});
	it("drops fallback geometry after a loading cycle even when the font count is unchanged", () => {
		const { draw, fonts } = setup();
		const cold = draw();
		fonts.ready = Promise.resolve();
		expect(draw()).toBe(cold);
		fonts.status = "loading";
		expect(draw()).toBe(cold);
		fonts.status = "loaded";
		expect(draw()).toBe(cold);
		expect(draw()).toBeLessThan(cold);
		fonts.size++;
		expect(draw()).toBe(cold);
	});
});
