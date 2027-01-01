// Run from either checkout after npm ci, pointing Node at the patched script.
import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({
	entryPoints: ["src/components/video-editor/captionTimeline.ts"],
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const { projectCaptionCues } = await import(
	"data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);

for (const [count, cuts] of [
	[50, 5],
	[1000, 100],
	[3600, 600],
	[7200, 1200],
]) {
	const cues = Array.from({ length: count }, (_, i) => ({
		id: "cue" + i,
		text: "test",
		startMs: i * 2000,
		endMs: i * 2000 + 1800,
	}));
	const duration = (count * 2000) / cuts;
	const clips = Array.from({ length: cuts }, (_, i) => ({
		id: "clip" + i,
		startMs: i * duration,
		sourceStartMs: i * duration,
		endMs: (i + 1) * duration,
		speed: 1,
	}));
	projectCaptionCues(cues, clips);
	const samples = [];
	for (let round = 0; round < 5; round++) {
		const start = performance.now();
		const fragments = projectCaptionCues(cues, clips);
		samples.push(performance.now() - start);
		assert.equal(fragments.length, count);
		for (const [i, fragment] of fragments.entries()) {
			assert.equal(fragment.sourceCue, cues[i]);
			assert.equal(fragment.startMs, cues[i].startMs);
			assert.equal(fragment.endMs, cues[i].endMs);
		}
	}
	console.log(
		JSON.stringify({ count, cuts, medianMs: samples.sort((a, b) => a - b)[2], samples }),
	);
}
