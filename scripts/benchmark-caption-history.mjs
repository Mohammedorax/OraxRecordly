// From either checkout after npm ci run node <patched checkout>/scripts/benchmark-caption-history.mjs.
// Simulate ten zoom undos and the editor's applied-snapshot effect. No React or paint.
import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({
	entryPoints: ["src/components/video-editor/editorHistory.ts"],
	platform: "node",
	bundle: true,
	format: "esm",
	write: false,
});
const history = await import(
	"data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);
const move =
	history.restoreLiveEditorHistory ??
	((stack, live) => history.undoEditorHistoryStack(stack, live));
for (const count of [0, 100, 1800, 7200]) {
	const snapshot = {
		autoCaptions: Array.from({ length: count }, (_, i) => ({
			id: "cue-" + i,
			startMs: i * 2000,
			endMs: i * 2000 + 1800,
			text: "hello there my old friend",
			words: Array.from({ length: 5 }, (_, k) => ({
				text: "word" + k,
				startMs: i * 2000 + k * 320,
				endMs: i * 2000 + k * 320 + 300,
			})),
		})),
		clipRegions: [],
		annotationRegions: [],
		speedRegions: [],
		audioRegions: [],
		selectedZoomId: "zoom-1",
		selectedClipId: null,
		selectedAnnotationId: null,
		selectedAudioId: null,
	};
	const stack = history.createEditorHistoryStack();
	let live;
	for (let j = 0; j < 21; j++) {
		live = {
			...snapshot,
			zoomRegions: [
				{
					id: "zoom-1",
					startMs: 100 * j,
					endMs: 500 + 100 * j,
					focus: { cx: 0.5, cy: 0.5 },
					depth: 2,
				},
			],
		};
		history.recordEditorHistorySnapshot(stack, live);
	}
	const samples = [];
	let replaced = 0;
	for (let j = 0; j < 10; j++) {
		const start = performance.now();
		const next = move(stack, live, "undo");
		history.recordEditorHistorySnapshot(stack, next, { applyingHistory: true });
		samples.push(performance.now() - start);
		assert.equal(next.zoomRegions[0].startMs, 100 * (19 - j));
		assert.equal(next.autoCaptions.length, count);
		if (next.autoCaptions !== live.autoCaptions) replaced++;
		live = next;
	}
	samples.sort((a, b) => a - b);
	console.log(
		JSON.stringify({
			count,
			medianMs: (samples[4] + samples[5]) / 2,
			replaced,
			redo: stack.future.length,
			samples,
		}),
	);
}
