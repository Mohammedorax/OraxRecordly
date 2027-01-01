// node scripts/benchmark-native-mask.mjs [path-to-original-checkout]
import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { buildSync } from "esbuild";

async function loadMask(root) {
	const { outputFiles } = buildSync({
		entryPoints: [resolve(root, "electron/ipc/nativeVideoExport.ts")],
		bundle: true,
		platform: "node",
		format: "esm",
		write: false,
	});
	const module = await import(
		`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
	);
	return module.createNativeSquircleMaskPgmBuffer;
}

const mask = await loadMask(".");
const original = process.argv[2] ? await loadMask(process.argv[2]) : null;
for (const make of [original, mask]) make?.(40, 40, 5);
for (const [w, h, r] of [
	[640, 360, 24],
	[1280, 720, 32],
	[1920, 1080, 36],
	[3840, 2160, 72],
]) {
	const before = [],
		after = [];
	const rounds = w > 2000 ? 1 : 3;
	for (let i = 0; i < rounds; i++) {
		const start = performance.now();
		const expected = original?.(w, h, r);
		const split = performance.now();
		const actual = mask(w, h, r);
		after.push(performance.now() - split);
		if (expected) {
			before.push(split - start);
			assert(actual.equals(expected), "PGM bytes differ");
		}
	}
	console.log({ w, h, r, before, after });
}
