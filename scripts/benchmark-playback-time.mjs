// Run node <patched checkout>/scripts/benchmark-playback-time.mjs from each checkout.
// Three timeline maps and two active-clip lookups per simulated tick, not a whole frame.
import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({
	entryPoints: ["src/components/video-editor/types.ts"],
	platform: "node",
	bundle: true,
	format: "esm",
	write: false,
});
const { mapTimelineTimeToSourceTime: map, findClipAtTimelineTime: find } = await import(
	"data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);
const report = [];
for (const size of [100, 1200, 7200]) {
	const clips = Array.from({ length: size }, (_, i) => ({
		id: String(i),
		startMs: i * 2000,
		endMs: i * 2000 + 2000,
		speed: 1,
		sourceStartMs: (size - i) * 2000,
	}));
	function tick(time) {
		return (
			map(time, clips) +
			map(time, clips) +
			map(time, clips) +
			find(time, clips).startMs +
			find(time, clips).speed
		);
	}
	function simulate() {
		let sum = 0;
		for (let i = 0; i < 3000; i++) sum += tick((size - 50) * 2000 + i * 33);
		return sum;
	}
	const expected = simulate();
	const times = [];
	for (let i = 0; i < 5; i++) {
		const now = performance.now();
		const checksum = simulate();
		times.push(performance.now() - now);
		assert.equal(checksum, expected);
	}
	report.push(() => {
		// Count copies only after all timed fixtures have completed.
		const original = Array.prototype.slice;
		let copies = 0;
		try {
			Array.prototype.slice = function (...args) {
				if (this.length === size && this[0] === clips[0] && args.length === 0) copies++;
				return original.apply(this, args);
			};
			assert.equal(simulate(), expected);
		} finally {
			Array.prototype.slice = original;
		}
		console.log(
			JSON.stringify({
				size,
				medianMs: times.sort((a, b) => a - b)[2],
				copies,
				copiedSlots: copies * size,
				expected,
			}),
		);
	});
}
for (const print of report) print();
