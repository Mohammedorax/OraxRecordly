// node [--jitless] scripts/benchmark-timeline-layout.mjs
import { deepStrictEqual } from "node:assert";
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
	stdin: {
		contents: 'export * from "./clipPresentation"; export * from "./timelineSpanLookup";',
		resolveDir: "src/components/video-editor/timeline/core",
	},
	platform: "node",
	bundle: true,
	format: "esm",
	write: false,
});
const { createTimelineSpanLookup, getRegionDisplaySpan, getEmbeddedCaptionSpan } = await import(
	`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);
for (const n of [10, 100, 1200, 3600, 7200]) {
	const clips = Array.from({ length: n }, (_, i) => ({
		span: { start: i * 2000, end: i * 2000 + 2000 },
		displaySpan: { start: i * 2000 + 96, end: i * 2000 + 1904 },
	}));
	const items = clips.map(({ span }, id) => ({ id, span }));
	const cues = items.flatMap(({ span }) =>
		[0, 1000].map((d) => ({ start: span.start + d, end: span.start + d + 900 })),
	);
	function run(indexed) {
		const start = performance.now();
		const lookup = indexed ? createTimelineSpanLookup(clips) : null;
		const mapped = items.map((item, index) => ({
			...item,
			displaySpan: lookup
				? lookup.clipSpan(item.span, index)
				: getRegionDisplaySpan(item.span, clips),
		}));
		const middle = performance.now();
		const captions = indexed ? createTimelineSpanLookup(mapped) : null;
		const result = cues.map((q) =>
			captions ? captions.captionSpan(q) : getEmbeddedCaptionSpan(q, mapped),
		);
		const end = performance.now();
		return { clipMs: middle - start, captionMs: end - middle, mapped, result };
	}
	const before = run(false),
		after = run(true);
	deepStrictEqual(after.mapped, before.mapped);
	deepStrictEqual(after.result, before.result);
	for (const indexed of [false, true]) {
		run(indexed);
		const samples = Array.from({ length: 5 }, () => run(indexed));
		const median = (key) => samples.map((s) => s[key]).sort((a, b) => a - b)[2];
		console.log(n, indexed ? "indexed" : "scan", median("clipMs"), median("captionMs"));
	}
}
