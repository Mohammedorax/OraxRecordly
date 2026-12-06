import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeExportStream, discardOwnedExportPath, openExportStream } from "./exportStream";
import { journalExportTemp, removeExportTempJournal } from "./exportTempJournal";
import {
	findExportWorkingRoot,
	getExportWorkingDirectory,
	getExportWorkingDirectorySettings,
	setExportWorkingFolder,
} from "./exportWorkingDirectory";

let root: string;
vi.mock("electron", () => ({ app: { getPath: (key: string) => path.join(root, key) } }));
beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recordly-working-folder-")));
});
afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

it("stages streams on the selected drive and keeps pending saves valid after a reset", async () => {
	const folder = path.join(root, "chosen");
	await fs.mkdir(folder);
	const selected = await setExportWorkingFolder(folder);
	expect(path.dirname(selected.path)).toBe(folder);
	expect(await getExportWorkingDirectorySettings()).toEqual(selected);
	const { streamId, tempPath } = await openExportStream();
	await closeExportStream(streamId);
	expect(await findExportWorkingRoot(tempPath)).toBe(selected.path);
	expect(await setExportWorkingFolder(null)).toEqual({
		path: path.join(root, "temp"),
		custom: false,
	});
	expect(await findExportWorkingRoot(tempPath)).toBe(selected.path);
	expect(await discardOwnedExportPath(tempPath)).toBe(true);
	expect(await setExportWorkingFolder(folder)).toEqual(selected);
});

it("keeps user files beneath the selected parent outside journal recovery", async () => {
	const folder = path.join(root, "chosen");
	await fs.mkdir(folder);
	const selected = await setExportWorkingFolder(folder);
	const name = "recordly-export-123456-history.mp4";
	expect(await journalExportTemp(path.join(folder, name))).toBeUndefined();
	const journal = await journalExportTemp(path.join(selected.path, name));
	expect(journal).toBeDefined();
	await removeExportTempJournal(journal);
	await fs.rmdir(selected.path);
	await expect(getExportWorkingDirectory()).rejects.toMatchObject({
		directory: selected.path,
		message: expect.stringContaining("unavailable"),
	});
	await setExportWorkingFolder(null);
	expect(await getExportWorkingDirectory()).toBe(path.join(root, "temp"));
});
