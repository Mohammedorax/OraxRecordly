import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queueProjectOperation, writeProjectFileAtomically } from "./atomicSave";
import { createUntitledProject } from "./createUntitledProject";
import {
	checkpointProject,
	historyDirectory,
	readProjectHistory,
	transferProjectHistory,
} from "./projectHistory";
import { renameLibraryProject } from "./renameLibraryProject";
import { trashLibraryProjects } from "./trashProjects";

let dir: string;
let file: string;
const now = Date.UTC(2026, 1, 1);
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-history-"));
	file = path.join(dir, "file.recordly");
	vi.spyOn(fs, "statfs").mockResolvedValue({ bavail: 10_000_000, bsize: 4096 } as Awaited<
		ReturnType<typeof fs.statfs>
	>);
});
afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(dir, { recursive: true, force: true });
});

async function history() {
	const values: string[] = [];
	for await (const item of readProjectHistory(file)) values.push(item.contents);
	return values;
}

it("bounds rapid edits and retains both ten recent snapshots and daily history", async () => {
	for (let i = 0; i < 9; i++) await checkpointProject(file, "day" + i, now + i * 86400000);
	const start = now + 9 * 86400000;
	for (let i = 0; i < 12; i++) {
		await checkpointProject(file, "edit" + i, start + i * 300000);
		await checkpointProject(file, "ignored", start + i * 300000 + 10);
	}
	expect(await history()).toEqual([
		...Array.from({ length: 10 }, (_, i) => "edit" + (11 - i)),
		...Array.from({ length: 6 }, (_, i) => "day" + (8 - i)),
	]);
});

it("never follows a redirected history folder", async () => {
	const other = path.join(dir, "other");
	await fs.mkdir(other);
	await fs.symlink(other, historyDirectory(file), "junction");
	await expect(checkpointProject(file, "data", now)).rejects.toThrow();
	expect(await fs.readdir(other)).toEqual([]);
	expect(await history()).toEqual([]);
});

it("reserves an orphaned history across new saves, generated names and renames", async () => {
	file = path.join(dir, "Untitled Project.recordly");
	await checkpointProject(file, "previous", now);
	await expect(writeProjectFileAtomically(file, "new")).rejects.toThrow(/backup/i);
	const generated = await createUntitledProject(dir, "different");
	expect(generated).toBe(path.join(dir, "Untitled Project 1.recordly"));
	await expect(
		renameLibraryProject(generated, "Untitled Project", [generated], () => []),
	).rejects.toThrow(/backup/i);
	expect(await history()).toEqual(["previous"]);
});

it("queues trash behind the active writer and recycles verified history before name reuse", async () => {
	await fs.writeFile(file, "active");
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const writer = queueProjectOperation([file], async () => {
		await pending;
		await checkpointProject(file, "old", now);
	});
	const trash = vi.fn(async (name: string) => {
		await fs.unlink(name);
	});
	const result = trashLibraryProjects([file], {
		list: async () => ({ entries: [{ path: file }] }),
		thumbnailPath: (p) => p + ".png",
		trash,
	});
	await new Promise((resolve) => setImmediate(resolve));
	expect(trash).not.toHaveBeenCalled();
	release();
	await writer;
	expect(await result).toEqual({ deleted: [file], errors: [] });
	expect(trash).toHaveBeenCalledTimes(2);
	await writeProjectFileAtomically(file, "new");
	expect(await history()).toEqual([]);
});

it("leaves damaged checkpoints and unrelated files out of trash", async () => {
	await fs.writeFile(file, "active");
	await checkpointProject(file, "old", now);
	const folder = historyDirectory(file);
	const [bad] = await fs.readdir(folder);
	await fs.writeFile(path.join(folder, bad), "corrupted");
	await fs.writeFile(path.join(folder, "user.txt"), "user");
	const trash = vi.fn(async (name: string) => {
		await fs.unlink(name);
	});
	await trashLibraryProjects([file], {
		list: async () => ({ entries: [{ path: file }] }),
		thumbnailPath: (p) => p + ".png",
		trash,
	});
	expect(trash).toHaveBeenCalledTimes(1);
	expect((await fs.readdir(folder)).sort()).toEqual([bad, "user.txt"]);
	await expect(writeProjectFileAtomically(file, "new")).rejects.toThrow(/backup/i);
});

it("transfers verified checkpoints on rename without moving unrelated files", async () => {
	await checkpointProject(file, "saved", now);
	const note = path.join(historyDirectory(file), "keep.txt");
	await fs.writeFile(note, "untouched");
	const target = path.join(dir, "renamed.recordly");
	await transferProjectHistory(file, target);
	expect(await history()).toEqual([]);
	file = target;
	expect(await history()).toEqual(["saved"]);
	expect(await fs.readFile(note, "utf8")).toBe("untouched");
});

it("does not use damaged generations or remove unrelated data", async () => {
	await checkpointProject(file, "valid", now);
	const directory = historyDirectory(file);
	const [old] = await fs.readdir(directory);
	await fs.writeFile(path.join(directory, old), "damaged");
	await fs.writeFile(path.join(directory, "notes.txt"), "keep");
	for (let i = 1; i <= 12; i++) await checkpointProject(file, String(i), now + i * 300000);
	expect((await history()).length).toBe(10);
	expect(await fs.readFile(path.join(directory, old), "utf8")).toBe("damaged");
	expect(await fs.readFile(path.join(directory, "notes.txt"), "utf8")).toBe("keep");
});

it("leaves the primary and existing history alone on a low-space volume", async () => {
	await checkpointProject(file, "previous", now);
	vi.mocked(fs.statfs).mockResolvedValueOnce({ bavail: 512, bsize: 4096 } as Awaited<
		ReturnType<typeof fs.statfs>
	>);
	await checkpointProject(file, "new", now + 300000);
	expect(await history()).toEqual(["previous"]);
});
