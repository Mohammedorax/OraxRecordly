// From either checkout after npm ci, run node <patched checkout>/scripts/benchmark-drag-snap.mjs.
import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({
	entryPoints: ["src/components/video-editor/timeline/core/clipPresentation.ts"],
	platform: "node",
	bundle: true,
	format: "esm",
	write: false,
});
const { snapRegionSpan, getClipDisplaySpan } = await import(
	"data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);
for (const n of [20, 400, 1200, 3600, 7200]) {
	const spans = Array.from({ length: n }, (_, i) => ({ start: i * 2000, end: (i + 1) * 2000 }));
	const clips = spans.map((span) => ({ span, displaySpan: getClipDisplaySpan(span, spans, 1) }));
	const targets = Array.from({ length: n + 1 }, (_, i) => 2000 * i);
	for (const edge of [undefined, "end"]) {
		const times = [];
		for (let i = 0; i < 6; i++) {
			const span = { start: 15001 + i, end: 18000 - i };
			const now = performance.now();
			const out = snapRegionSpan(span, targets, clips, 1, edge);
			times.push(performance.now() - now);
			assert.equal(out.end, 18000);
			assert.equal(out.start, edge ? span.start : span.start + i);
		}
		console.log(n, edge ?? "drag", times.slice(1).sort((a, b) => a - b)[2]);
	}
}
