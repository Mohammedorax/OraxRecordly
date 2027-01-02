// Run from the base and candidate checkout to compare timeline lookups.
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
	entryPoints: ["src/lib/transitions/clipTransitions.ts"],
	platform: "node",
	bundle: true,
	format: "esm",
	write: false,
});
const api = await import(
	"data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const { clipTransitionBlackAlpha, findActiveTransitionWindow } = api;
const resolve = api.prepareClipTransitionWindows ?? api.resolveClipTransitionWindows;
for (const n of [50, 1200, 3600])
	for (const kind of ["fade", "crossfade"]) {
		const clips = Array.from({ length: n }, (_, i) => ({
			startMs: i * 500,
			endMs: i * 500 + 500,
		}));
		const windows = resolve(clips, { kind, durationMs: 320 });
		const times = [];
		let checksum = 0;
		for (let j = 0; j < 4; j++) {
			const a = performance.now();
			for (let i = 0; i < n * 15; i++) {
				const t = (i * 1000) / 30;
				checksum +=
					kind === "fade"
						? clipTransitionBlackAlpha(t, windows)
						: findActiveTransitionWindow(t, windows)?.boundaryMs || 0;
			}
			times.push(performance.now() - a);
		}
		console.log(n, kind, times.slice(1).sort((a, b) => a - b)[1], checksum);
	}
