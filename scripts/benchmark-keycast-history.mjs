// node scripts/benchmark-keycast-history.mjs [path-to-checkout]
import { resolve } from "node:path";
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
	stdin: {
		contents: 'export * from "./keycastModel"; export * from "./keycastRenderer";',
		resolveDir: resolve(process.argv[2] ?? ".", "src/lib/keycast"),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { resolveKeycastHistory, planKeycastBadge, DEFAULT_KEYCAST_SETTINGS } = await import(
	`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);
// Mock canvas measurement to isolate the CPU cost of planning, without painting.
const ctx = {
	save: () => undefined,
	restore: () => undefined,
	measureText(label) {
		return { width: label.length * 12 };
	},
};
for (const count of [100, 1000, 10000, 36000]) {
	const events = Array.from({ length: count }, (_, i) => ({
		timeMs: i * 200,
		keys: [String(i % 10)],
	}));
	const settings = { ...DEFAULT_KEYCAST_SETTINGS, enabled: true, lines: 2 };
	const input = { events, settings, width: 1920, height: 1080, isMac: false };
	for (const plan of [false, true]) {
		let checksum = 0;
		function run() {
			const start = performance.now();
			for (let j = 0; j < 3000; j++) {
				const timeMs = (count * 200 * j) / 3000;
				checksum += plan
					? planKeycastBadge(ctx, { ...input, timeMs }).historyLabels.length
					: resolveKeycastHistory(events, timeMs).length;
			}
			return performance.now() - start;
		}
		run();
		const samples = Array.from({ length: 5 }, run).sort((a, b) => a - b);
		console.log(count, plan ? "plan" : "history", samples[2], checksum);
	}
}
