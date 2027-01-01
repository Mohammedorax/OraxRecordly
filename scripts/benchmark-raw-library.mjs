// Node 22.15+ from either checkout, using the script from the patched checkout:
// node --experimental-test-module-mocks --experimental-strip-types scripts/benchmark-raw-library.mjs
// Times the renderer refresh only, excluding disk IPC, React reconciliation and paint.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";

let visible;
mock.module("react", {
	namedExports: {
		useState: (value) => [
			value,
			(next) => {
				if (Array.isArray(value)) visible = next;
			},
		],
		useCallback: (fn) => fn,
		useEffect: () => undefined,
	},
});
const hook = resolve("src/components/video-editor/dashboard/useRawLibrary.ts");
const { useRawLibrary } = await import(pathToFileURL(hook).href);
for (const [size, count] of [
	[100, 5],
	[1000, 250],
	[5000, 0],
	[5000, 1000],
]) {
	const rows = Array.from({ length: size }, (_, i) => ({
		path:
			"C:\\Users\\Synthetic\\Videos\\Recordly\\Cache\\recording-" +
			(1700000000000 + i) +
			".mp4",
		name: "clip" + i,
		createdAt: i,
	}));
	const hidden = JSON.stringify(rows.slice(0, count).map((row) => row.path));
	let reads = 0;
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem(key) {
				if (key !== "recordly.raw-hidden.v1") return null;
				reads++;
				return hidden;
			},
		},
	});
	globalThis.window = {
		electronAPI: { listRecordings: async () => ({ success: true, value: rows }) },
	};
	// biome-ignore lint/correctness/useHookAtTopLevel: React is mocked for each independent fixture.
	const { refresh } = useRawLibrary(false);
	await refresh();
	const samples = [];
	for (let run = 0; run < 5; run++) {
		reads = 0;
		visible = undefined;
		const start = performance.now();
		await refresh();
		samples.push(performance.now() - start);
		assert.equal(visible.length, size - count);
		assert.equal(visible[0].rawSource, rows[count]);
	}
	console.log(
		JSON.stringify({ size, count, reads, medianMs: samples.sort((a, b) => a - b)[2], samples }),
	);
}
