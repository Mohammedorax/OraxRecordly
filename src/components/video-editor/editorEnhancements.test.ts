import { describe, expect, it, vi } from "vitest";
import { renderAnnotations } from "@/lib/exporter/annotationRenderer";
import {
	clickEffectForButton,
	cursorZoomCompensation,
	normalizeCursorEffects,
} from "./cursorButtons";
import { pixelGrid, samplePixelGrid } from "./pixelate";
import { normalizeProjectEditor } from "./projectPersistence";
import { DEFAULT_ANNOTATION_STYLE } from "./types";

describe("editor overlays", () => {
	it("keeps left click independent and respects explicit none and inherited effects", () => {
		const buttons = normalizeCursorEffects({ right: "none", middle: "ripple", left: "echo" });
		expect(buttons).toEqual({ right: "none", middle: "ripple" });
		expect(clickEffectForButton("spotlight", buttons, "click")).toBe("spotlight");
		expect(clickEffectForButton("spotlight", buttons, "double-click")).toBe("spotlight");
		expect(clickEffectForButton("spotlight", buttons, "right-click")).toBe("none");
		expect(clickEffectForButton("spotlight", buttons, "middle-click")).toBe("ripple");
		expect(clickEffectForButton("spotlight", undefined, "right-click")).toBe("spotlight");
		expect(normalizeCursorEffects({ right: "unsupported" })).toBeUndefined();
		expect(normalizeProjectEditor({ cursorEffects: buttons }).cursorEffects).toEqual(buttons);
	});
	it("keeps the pixel grid stable when export resolution doubles", () => {
		expect(pixelGrid(200, 100, 10)).toEqual({ columns: 20, rows: 10 });
		expect(pixelGrid(400, 200, 20)).toEqual(pixelGrid(200, 100, 10));
		expect(pixelGrid(1, 1, 30)).toEqual({ columns: 1, rows: 1 });
		const ctx = { clearRect: vi.fn(), drawImage: vi.fn() };
		const buffer = {
			width: 1,
			height: 1,
			getContext: () => ctx,
		} as unknown as HTMLCanvasElement;
		const source = {} as HTMLCanvasElement;
		expect(samplePixelGrid(buffer, source, 20, 35, 200, 100, 10)).toBe(true);
		expect(ctx.drawImage).toHaveBeenCalledWith(source, 20, 35, 200, 100, 0, 0, 20, 10);
	});
	it("preserves mask mode across saves and draws an opaque fallback without an intermediate canvas", async () => {
		const data = normalizeProjectEditor({
			annotationRegions: [
				{
					type: "blur",
					id: "a",
					content: "",
					startMs: 0,
					endMs: 1000,
					position: { x: 10, y: 10 },
					size: { width: 20, height: 20 },
					zIndex: 1,
					style: { ...DEFAULT_ANNOTATION_STYLE, blurMode: "pixelate" },
				},
			],
		});
		const regions = normalizeProjectEditor(JSON.parse(JSON.stringify(data))).annotationRegions;
		expect(regions[0].style.blurMode).toBe("pixelate");
		const ctx = {
			beginPath: vi.fn(),
			save: vi.fn(),
			clip: vi.fn(),
			restore: vi.fn(),
			roundRect: vi.fn(),
			fillRect: vi.fn(),
		} as unknown as CanvasRenderingContext2D;
		await renderAnnotations(ctx, regions, 1920, 1080, 50);
		expect(ctx.fillRect).toHaveBeenCalled();
		expect(ctx.restore).toHaveBeenCalledTimes(1);
	});
});

it("compensates cursor size at each supported zoom only if requested", () => {
	for (const scale of [1, 1.5, 2, 3, 4, 6, 8]) {
		expect(cursorZoomCompensation(scale, true) * scale).toBeCloseTo(1);
		expect(cursorZoomCompensation(scale, false)).toBe(1);
	}
	expect(cursorZoomCompensation(0, true)).toBe(1);
	expect(
		normalizeProjectEditor({ cursorEffects: { constantSize: true } }).cursorEffects
			?.constantSize,
	).toBe(true);
});
