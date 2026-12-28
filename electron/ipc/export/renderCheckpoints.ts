import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { NativeStaticLayoutExportArgsConfig } from "../nativeVideoExport";

const DAY = 86400000;
const active = new Set<string>();
const entryPattern = /^(\d+)-([a-f0-9]{64})\.mp4$/;
const maxCacheBytes = 4 * 1024 ** 3;

async function digest(file: string) {
	const hash = createHash("sha256");
	for await (const block of createReadStream(file)) hash.update(block);
	return hash.digest("hex");
}

async function identity(file: string) {
	const s = await fs.stat(file, { bigint: true });
	if (!s.isFile()) throw new Error("Not a regular file");
	return [file, s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].map(String);
}

async function clean(dir: string) {
	if (!(await fs.lstat(dir)).isDirectory()) return;
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		if (entry.isFile() && entryPattern.test(entry.name))
			await fs.unlink(path.join(dir, entry.name));
	}
	await fs.rmdir(dir);
}

export async function pruneRenderCheckpoints(root: string) {
	for (const entry of await fs.readdir(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || !/^\.render-[a-f0-9]{64}$/.test(entry.name)) continue;
		const dir = path.join(root, entry.name);
		const stat = await fs.lstat(dir).catch(() => null);
		if (stat && !active.has(dir) && Date.now() - stat.mtimeMs > DAY)
			await clean(dir).catch(() => undefined);
	}
}

// Only completed, validated video parts are linked. Session-specific paths and
// audio are excluded: the final audio is always rebuilt against the new job.
export async function openRenderCheckpoints(
	root: string,
	config: NativeStaticLayoutExportArgsConfig,
	chunkSeconds: number,
	ffmpeg: string,
	encoder: "cpu" | "qsv" = "cpu",
) {
	const { outputPath: _output, staticBackgroundPath, maskPath, ...settings } = config;
	if (encoder === "cpu") delete settings.sourceBitrate;
	const source = await identity(config.inputPath);
	const key = createHash("sha256")
		.update(
			JSON.stringify([
				encoder === "qsv" ? "qsv-v2" : 1,
				source,
				settings,
				chunkSeconds,
				await identity(ffmpeg),
				staticBackgroundPath && (await digest(staticBackgroundPath)),
				maskPath && (await digest(maskPath)),
			]),
		)
		.digest("hex");
	const dir = path.join(root, `.render-${key}`);
	if (active.has(dir)) return null;
	active.add(dir);
	try {
		await fs.mkdir(dir, { mode: 0o700 }).catch((error) => {
			if (error.code !== "EEXIST") throw error;
		});
		const info = await fs.lstat(dir);
		if (!info.isDirectory() || Date.now() - info.mtimeMs > DAY)
			throw new Error("Unavailable render cache");
		const parts = new Map<number, { file: string; hash: string }>();
		let used = 0;
		for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
			const match = entryPattern.exec(entry.name);
			if (!entry.isFile() || !match) continue;
			const file = path.join(dir, entry.name);
			used += (await fs.lstat(file)).size;
			parts.set(Number(match[1]), { file, hash: match[2] });
		}
		return {
			async unchanged() {
				return JSON.stringify(source) === JSON.stringify(await identity(config.inputPath));
			},
			async restore(index: number, target: string) {
				const part = parts.get(index);
				if (!part || !(await fs.lstat(dir)).isDirectory()) return false;
				const stat = await fs.lstat(part.file);
				if (!stat.isFile() || stat.size > maxCacheBytes) return false;
				if ((await digest(part.file)) !== part.hash) {
					await fs.unlink(part.file);
					used -= stat.size;
					return false;
				}
				// Exclusive creation avoids overwriting any other job's output.
				await fs.link(part.file, target);
				return true;
			},
			async save(index: number, file: string) {
				const stat = await fs.lstat(file);
				if (
					!stat.isFile() ||
					!stat.size ||
					used + stat.size > maxCacheBytes ||
					!(await fs.lstat(dir)).isDirectory()
				)
					return;
				const hash = await digest(file);
				await fs.link(file, path.join(dir, `${index}-${hash}.mp4`));
				used += stat.size;
			},
			async close(remove: boolean) {
				try {
					if (remove) await clean(dir).catch(() => undefined);
				} finally {
					active.delete(dir);
				}
			},
		};
	} catch {
		active.delete(dir);
		return null;
	}
}
