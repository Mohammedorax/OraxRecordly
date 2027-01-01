// From either checkout after npm ci, run node <patched checkout>/scripts/benchmark-item-snap.mjs.
// Exercise Item and its drag handler without a DOM, a React scheduler or drag event listeners.
import assert from "node:assert/strict";
import { build } from "esbuild";

const base = "src/components/video-editor/timeline/";
const result = await build({
	stdin: {
		contents: `
export { default as Item } from "./Item";
export { buildAllRegionSpans,buildTimelineItems } from "./model/timelineModel";
export { getClipDisplaySpan,getEmbeddedCaptionSpan } from "./core/clipPresentation";
`,
		resolveDir: process.cwd() + "/" + base,
	},
	platform: "node",
	format: "esm",
	bundle: true,
	write: false,
	jsx: "transform",
	jsxFactory: "globalThis.element",
	plugins: [
		{
			name: "headless",
			setup(builder) {
				builder.onResolve({ filter: /.*/ }, (args) => {
					if (
						!args.importer.endsWith("Item.tsx") ||
						args.path.endsWith("/clipPresentation") ||
						args.path.endsWith("/time") ||
						args.path.endsWith("/clipSpeedChange")
					)
						return;
					return { path: args.path, namespace: "stub" };
				});
				builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: `
module.exports = {
 jsx:()=>null,jsxs:()=>null,useI18n:()=>({t:()=>""}), useTimelineContext:()=>({getSpanFromDragEvent:e=>e.delta,pixelsToValue:n=>n}),
 useTimelinePresentation:()=>globalThis.presentation, useDndMonitor:()=>undefined,
 useMemo:f=>f(), useRef:()=>({}),useCallback:f=>f,cn:()=>"",
 useItem:({data})=>{globalThis.handlers.push(data);return {}}
};
`,
				}));
			},
		},
	],
});
globalThis.element = () => null;
const {
	Item,
	buildTimelineItems,
	buildAllRegionSpans,
	getClipDisplaySpan,
	getEmbeddedCaptionSpan,
} = await import(
	"data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);
for (const [clips, captions] of [
	[10, 40],
	[100, 500],
	[200, 1000],
	[400, 2000],
]) {
	const fixture = {
		clipRegions: Array.from({ length: clips }, (_, i) => ({
			id: "clip" + i,
			startMs: i * 10000,
			endMs: (i + 1) * 10000,
			speed: 1,
		})),
		captionCues: Array.from({ length: captions }, (_, i) => ({
			id: "text" + i,
			text: "hello",
			startMs: i * 2000,
			endMs: i * 2000 + 1800,
		})),
		zoomRegions: [],
		audioRegions: [],
		annotationRegions: [],
	};
	const items = buildTimelineItems(fixture);
	const spans = items.filter((item) => item.variant === "clip").map((item) => item.span);
	globalThis.presentation = {
		regions: buildAllRegionSpans(fixture),
		clips: spans.map((span) => ({ span, displaySpan: getClipDisplaySpan(span, spans, 1) })),
	};
	const mounted = items.filter(
		(item) =>
			item.variant === "clip" ||
			getEmbeddedCaptionSpan(item.span, globalThis.presentation.clips),
	);
	const times = [],
		drag = [];
	for (let i = 0; i < 6; i++) {
		globalThis.handlers = [];
		const start = performance.now();
		for (const item of mounted) Item(item);
		const end = performance.now();
		const next = globalThis.handlers
			.at(-1)
			.getSpanFromDragEvent({ delta: { start: 2001, end: 3801 } });
		drag.push(performance.now() - end);
		times.push(end - start);
		assert.equal(globalThis.handlers.length, clips + captions);
		assert.ok(Math.abs(next.end - next.start - 1800) < 1e-6);
	}
	const median = (xs) => xs.slice(1).sort((a, b) => a - b)[2];
	console.log({
		clips,
		captions,
		mounted: mounted.length,
		itemMs: median(times),
		firstDragMs: median(drag),
	});
}
