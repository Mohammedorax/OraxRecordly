// node [--jitless] scripts/benchmark-cursor-history.mjs [path-to-checkout]
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { transformSync } from "esbuild";

// Isolate the original lookup functions so both revisions run without a DOM or GPU.
const source = readFileSync(
	resolve(process.argv[2] ?? ".", "src/components/video-editor/videoPlayback/cursorRenderer.ts"),
	"utf8",
);
const lookup = source.slice(
	source.indexOf("function findLatestSample("),
	source.indexOf("function getCursorSwaySpringConfig("),
);
const start = source.indexOf("function getCursorVisualState(");
const visual = source.slice(start, source.indexOf("/**", start));
const { code } = transformSync(lookup + "export " + visual, { loader: "ts", format: "esm" });
const { getCursorVisualState } = await import(
	`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
);

for (const [count, clickEvery] of [
	[300, 0],
	[1800, 0],
	[18000, 0],
	[108000, 0],
	[108000, 18000],
	[108000, 150],
]) {
	const samples = Array.from({ length: count }, (_, i) => ({
		timeMs: i * 33,
		cx: (i % 500) / 500,
		cy: 0.5,
		cursorType: "arrow",
		interactionType: clickEvery && i % clickEvery === 0 ? "click" : "move",
	}));
	let checksum = 0;
	function run() {
		const begin = performance.now();
		for (let i = 0; i < 300; i++) {
			const timeMs = (count - 300 + i) * 33;
			const state = getCursorVisualState(samples, timeMs, 250, 300);
			checksum +=
				(state.clickSample?.timeMs ?? -1) + state.clickProgress + state.cursorType.length;
		}
		return (performance.now() - begin) / 300;
	}
	run();
	const timings = Array.from({ length: 5 }, run).sort((a, b) => a - b);
	console.log(count, clickEvery, timings[2], checksum);
}
