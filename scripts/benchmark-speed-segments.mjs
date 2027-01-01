// node [--jitless] scripts/benchmark-speed-segments.mjs [path-to-checkout]
import { resolve } from "node:path";
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
	stdin: {
		contents: 'export * from "./editedTrackStrategy";export * from "./videoTimelineSegments";',
		resolveDir: resolve(process.argv[2] ?? ".", "src/lib/exporter"),
	},
	platform: "node",
	format: "esm",
	bundle: true,
	write: false,
});
const { buildEditedTrackSourceSegments, computeVideoSegments, splitVideoSegmentsBySpeed } =
	await import(
		`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
	);
for (const count of [10, 100, 600, 1200, 3600]) {
	const trims = Array.from({ length: count }, (_, i) => ({
		id: String(i),
		startMs: i * 4000,
		endMs: i * 4000 + 400,
	}));
	const speeds = trims.map((t) => ({
		...t,
		startMs: t.startMs + 1000,
		endMs: t.startMs + 2500,
		speed: 1.5,
	}));
	const kept = computeVideoSegments(count * 4, trims);
	for (const [name, run] of Object.entries({
		audio: () => buildEditedTrackSourceSegments(count * 4000, trims, speeds),
		video: () => splitVideoSegmentsBySpeed(kept, speeds),
	})) {
		const repeats = count < 100 ? 100 : count < 600 ? 10 : 1;
		const times = Array.from({ length: 6 }, () => {
			const start = performance.now();
			for (let i = 0; i < repeats; i++) {
				if (run().length !== count * 3) throw new Error("Unexpected output length");
			}
			return (performance.now() - start) / repeats;
		});
		console.log(count, name, times.slice(1).sort((a, b) => a - b)[2]);
	}
}
