import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRenderCheckpoints, pruneRenderCheckpoints } from "./renderCheckpoints";

let root: string;
let source: string;
let part: string;
const open = (width = 320, encoder: "cpu" | "qsv" = "cpu") =>
	openRenderCheckpoints(
		root,
		{
			inputPath: source,
			outputPath: path.join(root, "output.mp4"),
			width,
			height: 180,
			contentWidth: 320,
			contentHeight: 180,
			offsetX: 0,
			offsetY: 0,
			backgroundColor: "#000000",
			frameRate: 30,
			bitrate: 1000000,
			encodingMode: "balanced",
			durationSec: 300,
		},
		120,
		process.execPath,
		encoder,
	);
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-checkpoint-"));
	source = path.join(root, "private-source.mp4");
	part = path.join(root, "chunk.mp4");
	await fs.writeFile(source, "original");
	await fs.writeFile(part, "part");
});
afterEach(async () => {
	await fs.rm(root, { force: true, recursive: true });
});

describe("static export checkpoints", () => {
	it("never links a hardware segment into a software retry", async () => {
		const hardware = await open(320, "qsv");
		await hardware?.save(0, part);
		await hardware?.close(false);
		const software = await open();
		expect(await software?.restore(0, source)).toBe(false);
		await software?.close(true);
		const resumed = await open(320, "qsv");
		expect(await resumed?.restore(0, path.join(root, "resumed.mp4"))).toBe(true);
		await resumed?.close(true);
	});
	it("recovers a completed part after interruption and never replaces a destination", async () => {
		const job = await open();
		expect(await open()).toBeNull();
		await job?.save(0, part);
		await job?.close(false);
		await fs.unlink(part);
		const next = await open();
		await expect(next?.restore(0, source)).rejects.toMatchObject({ code: "EEXIST" });
		expect(await next?.restore(0, part)).toBe(true);
		expect(await fs.readFile(part, "utf8")).toBe("part");
		expect(await fs.readFile(source, "utf8")).toBe("original");
		await next?.close(true);
		expect(await fs.readdir(root)).toHaveLength(2);
	});
	it("rejects a changed source, other settings and corrupted output", async () => {
		const job = await open();
		await job?.save(0, part);
		await job?.close(false);
		const other = await open(640);
		expect(await other?.restore(0, source)).toBe(false);
		await other?.close(true);
		await fs.writeFile(part, "altered");
		const next = await open();
		expect(await next?.restore(0, source)).toBe(false);
		await next?.save(1, part);
		await fs.writeFile(source, "changed");
		expect(await next?.unchanged()).toBe(false);
		await next?.close(false);
		const changed = await open();
		expect(await changed?.restore(1, source)).toBe(false);
		await changed?.close(true);
	});
	it("expires only inactive owned parts, keeping unrelated files intact", async () => {
		const job = await open();
		await job?.save(0, part);
		const dir = path.join(
			root,
			(await fs.readdir(root)).find((name) => name.startsWith(".render-"))!,
		);
		const unrelated = path.join(dir, "other.txt");
		await fs.writeFile(unrelated, "keep");
		await fs.utimes(dir, 1, 1);
		await pruneRenderCheckpoints(root);
		expect(await fs.readdir(dir)).toHaveLength(2);
		await job?.close(false);
		await pruneRenderCheckpoints(root);
		expect(await fs.readdir(dir)).toEqual(["other.txt"]);
	});
});
