// node scripts/benchmark-canvas-captions.mjs [path-to-checkout]
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
	stdin: {
		contents: `export * from "./src/lib/exporter/captionRenderer";
			export * from "./src/components/video-editor/types";
			export * from "./src/components/video-editor/captionLayout";`,
		resolveDir: resolve(process.argv[2] ?? "."),
	},
	format: "iife",
	globalName: "cap",
	bundle: true,
	write: false,
});
const browser = await chromium.launch({ channel: "chrome" });
try {
	const page = await browser.newPage();
	await page.addScriptTag({ content: outputFiles[0].text });
	console.log(browser.version());
	for (const count of [5, 50, 500, 1800]) {
		const result = await page.evaluate((n) => {
			const canvas = document.createElement("canvas");
			canvas.width = 1280;
			canvas.height = 720;
			const ctx = canvas.getContext("2d");
			const measure = ctx.measureText.bind(ctx);
			let calls = 0;
			ctx.measureText = (text) => {
				calls++;
				return measure(text);
			};
			const cues = Array.from({ length: n }, (_, i) => ({
				id: "c" + i,
				startMs: i * 2000,
				endMs: i * 2000 + 1800,
				text: "Sample caption number " + i + " for testing",
			}));
			const settings = { ...window.cap.DEFAULT_AUTO_CAPTION_SETTINGS, enabled: true };
			const cache = window.cap.createCaptionLayoutCache();
			function batch() {
				calls = 0;
				const start = performance.now();
				for (let i = 0; i < 10; i++) {
					ctx.clearRect(0, 0, 1280, 720);
					window.cap.renderCaptions(
						ctx,
						cues,
						settings,
						1280,
						720,
						Math.floor(n / 2) * 2000 + i * 33 + 100,
						cache,
					);
				}
				return (performance.now() - start) / 10;
			}
			batch();
			const timings = Array.from({ length: 5 }, batch).sort((a, b) => a - b);
			return { medianMs: timings[2], measurementsPerFrame: calls / 10 };
		}, count);
		console.log(count, result);
	}
} finally {
	await browser.close();
}
