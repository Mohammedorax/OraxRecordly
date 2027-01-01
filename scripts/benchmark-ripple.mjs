// From either checkout after npm ci, run node <patched checkout>/scripts/benchmark-ripple.mjs.
import assert from "node:assert/strict";
import { build } from "esbuild";

async function load(name) {
	const result = await build({
		entryPoints: ["src/components/video-editor/" + name + ".ts"],
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
	});
	return import(
		"data:text/javascript;base64," +
			Buffer.from(result.outputFiles[0].contents).toString("base64")
	);
}
const { packClipSequence, rippleRegions } = await load("clipSequence");
const { projectBaselineAtDuration } = await load("projectDirtyState");

for (const size of [20, 100, 600, 1200]) {
	const clips = Array.from({ length: size }, (_, i) => ({
		id: "clip" + i,
		startMs: i * 12000,
		endMs: (i + 1) * 12000,
		speed: 1,
	}));
	const after = packClipSequence([...clips].reverse());
	const zoomRegions = Array.from({ length: size / 4 }, (_, i) => ({
		id: "zoom" + i,
		startMs: 48000 * i,
		endMs: 48000 * i + 3000,
	}));
	const trimRegions = clips.map(({ id, endMs }) => ({ id, startMs: endMs - 1000, endMs }));
	const saved = { editor: { trimRegions, zoomRegions } };
	for (const [operation, run, expected] of [
		["reverse", () => rippleRegions(zoomRegions, clips, after), (size - 1) * 12000],
		["legacy", () => projectBaselineAtDuration(saved, size * 12).editor.zoomRegions, 0],
	]) {
		run();
		const samples = [];
		for (let i = 0; i < 5; i++) {
			const start = performance.now();
			const output = run();
			samples.push(performance.now() - start);
			assert.equal(output.length, zoomRegions.length);
			assert.equal(output[0].startMs, expected);
		}
		console.log(
			JSON.stringify({
				size,
				operation,
				medianMs: samples.sort((a, b) => a - b)[2],
				samples,
			}),
		);
	}
}
