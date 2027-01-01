// node [--jitless] scripts/benchmark-native-plan.mjs [path-to-checkout]
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { transformSync } from "esbuild";

// Load just the planning methods without initializing Electron, codecs or a GPU.
const source = readFileSync(
	resolve(process.argv[2] ?? ".", "src/lib/exporter/modernVideoExporter.ts"),
	"utf8",
);
function section(from, to) {
	const start = source.indexOf(from);
	const end = source.indexOf(to, start);
	if (start < 0 || end < 0) throw new Error("Missing native planner section: " + from);
	return source.slice(start, end);
}
const { code } = transformSync(
	`
	${section("const MIN_NATIVE_STATIC_LAYOUT_SPEED", "function buildNativeStaticLayoutTimelineSegments")}
	export class Planner {
		${section("private buildNativeTrimSegments", "private getNativeStaticLayoutEffectiveDuration")}
		${section("private buildNativeStaticLayoutSourceSegments", "private buildNativeStaticLayoutVideoTimelineSegments")}
	}
`,
	{ loader: "ts", format: "esm" },
);
const { Planner } = await import(
	`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
);
const planner = new Planner();
for (const n of [10, 100, 600, 1200, 3600]) {
	const trimRegions = Array.from({ length: n }, (_, i) => ({
		id: String(i),
		startMs: i * 4000,
		endMs: i * 4000 + 400,
	}));
	const speedRegions = trimRegions.map((t) => ({
		...t,
		startMs: t.startMs + 1000,
		endMs: t.startMs + 2500,
		speed: 1.5,
	}));
	planner.config = { trimRegions, speedRegions };
	const samples = Array.from({ length: 6 }, () => {
		const start = performance.now();
		const segments = planner.buildNativeStaticLayoutSourceSegments(n * 4000);
		const elapsed = performance.now() - start;
		if (segments.length !== n * 3) throw new Error("Unexpected segment count");
		return elapsed;
	});
	console.log(n, samples.slice(1).sort((a, b) => a - b)[2]);
}
