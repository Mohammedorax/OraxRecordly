// node [--jitless] scripts/benchmark-linked-zoom.mjs [path-to-checkout]
import { resolve } from "node:path";
import { buildSync } from "esbuild";

// Bundle ahead of timing so --jitless works without Node's WebAssembly TS loader.
const source = "src/components/video-editor/videoPlayback/zoomRegionUtils.ts";
const { outputFiles } = buildSync({
	entryPoints: [resolve(process.argv[2] ?? ".", source)],
	bundle: true,
	write: false,
	platform: "node",
	format: "esm",
});
const { findDominantRegion } = await import(
	`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);
const slow = process.execArgv.includes("--jitless");
for (const count of [10, 100, 500, 1000]) {
	const regions = Array.from({ length: count }, (_, i) => ({
		id: `zoom-${String(i).padStart(5, "0")}`,
		startMs: 4000 * i,
		endMs: 4000 * i + 3000,
		depth: 2,
		focus: { cx: 0.5, cy: 0.5 },
	}));
	for (const connectZooms of [true, false]) {
		const frames = count < 500 ? (slow ? 200 : 2000) : slow ? 12 : 100;
		let checksum = 0;
		function run() {
			const start = performance.now();
			for (let i = 0; i < frames; i++) {
				const timeMs = (i * 4000 * count) / frames + 123;
				checksum += findDominantRegion(regions, timeMs, { connectZooms }).strength;
			}
			return (performance.now() - start) / frames;
		}
		run();
		const samples = Array.from({ length: 5 }, run).sort((a, b) => a - b);
		console.log({ count, connectZooms, frames, medianMs: samples[2], checksum });
	}
}
