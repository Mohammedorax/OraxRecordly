import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, open } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./", import.meta.url));
// Keep the arm64 dependency isolated so Intel build hosts can stage it too.
// Only the locked package is installed, and its lifecycle scripts never run.
const npm = process.env.npm_execpath;
const args = ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"];
if (process.arch !== "arm64" || process.platform !== "darwin") args.push("--force");
execFileSync(npm ? process.execPath : "npm", npm ? [npm, ...args] : args, {
	cwd: root,
	stdio: "inherit",
	windowsHide: true,
});

// ffprobe-static 3.1.0 ships an Intel executable even in its darwin/arm64 directory.
for (const [arch, source, cpu] of [
	["arm64", "./node_modules/@ffprobe-installer/darwin-arm64/ffprobe", 0x0100000c],
	["x64", "../../node_modules/ffprobe-static/bin/darwin/x64/ffprobe", 0x01000007],
]) {
	const input = new URL(source, import.meta.url);
	const file = await open(input, "r");
	try {
		const header = Buffer.alloc(16);
		await file.read(header);
		if (
			header.readUInt32LE(0) !== 0xfeedfacf ||
			header.readUInt32LE(4) !== cpu ||
			header.readUInt32LE(12) !== 2
		) {
			throw new Error(`Expected a macOS ${arch} FFprobe executable at ${input}`);
		}
	} finally {
		await file.close();
	}
	const directory = new URL(`../../.tmp/mac-ffprobe/${arch}/`, import.meta.url);
	await mkdir(directory, { recursive: true });
	const output = new URL("ffprobe", directory);
	await copyFile(input, output);
	await chmod(output, 0o755);
	console.log(`Verified and staged macOS ${arch} FFprobe`);
}
