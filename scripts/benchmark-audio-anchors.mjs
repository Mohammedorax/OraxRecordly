// From either checkout after npm ci, run node <patched checkout>/scripts/benchmark-audio-anchors.mjs.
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
const { packClipSequence, rippleRegionAnchors } = await load("clipSequence");
const { projectBaselineAtDuration } = await load("projectDirtyState");
for (const n of [20, 600, 1200, 3600, 7200]) {
	const clips = Array.from({ length: n }, (_, i) => ({
		id: "clip" + i,
		startMs: i * 2000,
		endMs: i * 2000 + 1500,
		speed: 1,
	}));
	const audioRegions = Array.from({ length: n / 2 }, (_, i) => ({
		id: "sound" + i,
		startMs: i * 4000 + 1600,
		endMs: i * 4000 + 2300,
	}));
	const after = packClipSequence([...clips].reverse());
	const saved = {
		editor: {
			trimRegions: clips.map((c) => ({ id: c.id, startMs: c.endMs, endMs: c.endMs + 500 })),
			audioRegions,
		},
	};
	const inside = audioRegions.map((r) => ({ ...r, startMs: r.startMs - 500 }));
	for (const [operation, run, expected] of [
		["reverse", () => rippleRegionAnchors(inside, clips, after), (n - 1) * 1500 + 1100],
		["legacy", () => projectBaselineAtDuration(saved, n * 2).editor.audioRegions, 1500],
	]) {
		run();
		const samples = [];
		for (let j = 0; j < 5; j++) {
			const start = performance.now();
			const out = run();
			samples.push(performance.now() - start);
			assert.equal(out.length, n / 2);
			assert.equal(out[0].startMs, expected);
		}
		console.log(
			JSON.stringify({ n, operation, medianMs: samples.sort((a, b) => a - b)[2], samples }),
		);
	}
}
