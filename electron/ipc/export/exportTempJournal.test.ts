import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { discardOwnedExportPath, registerOwnedExportPath } from "./exportStream";
import {
	createStaticExportWorkspace,
	journalExportTemp,
	recoverAbandonedExportTemps,
} from "./exportTempJournal";

let root: string;
let tempRoot: string;
let journalDirectory: string;

vi.mock("electron", () => ({
	app: { getPath: (key: string) => (key === "temp" ? tempRoot : path.join(root, "profile")) },
}));

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-export-recovery-"));
	tempRoot = path.join(root, "temp");
	journalDirectory = path.join(root, "profile", "export-temp-journal");
	await fs.mkdir(tempRoot);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(root, { recursive: true, force: true });
});

it("reclaims recorded temps of dead processes and preserves live, unowned, and out-of-root files", async () => {
	const disposable = path.join(tempRoot, "recordly-export-12345-discard.mp4");
	const active = path.join(tempRoot, "recordly-export-12345-active.mp4");
	const unowned = path.join(tempRoot, "recordly-export-12345-unowned.mp4");
	const outside = path.join(root, "recordly-export-12345-outside.mp4");
	for (const target of [disposable, active, unowned, outside]) await fs.writeFile(target, "data");
	const activeJournal = await journalExportTemp(active);
	expect(activeJournal).toBeDefined();
	const deadPid = 2_000_000_000;
	const deadJournal = path.join(journalDirectory, `${deadPid}-${randomUUID()}.json`);
	const outsideJournal = path.join(journalDirectory, `${deadPid}-${randomUUID()}.json`);
	await fs.writeFile(deadJournal, JSON.stringify({ tempPath: disposable }));
	await fs.writeFile(outsideJournal, JSON.stringify({ tempPath: outside }));
	const kill = process.kill.bind(process);
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (pid !== deadPid || signal !== 0) return kill(pid, signal);
		throw Object.assign(new Error("No such process"), { code: "ESRCH" });
	});

	await recoverAbandonedExportTemps();

	await expect(fs.stat(disposable)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(fs.stat(deadJournal)).rejects.toMatchObject({ code: "ENOENT" });
	for (const preserved of [active, unowned, outside]) {
		await expect(fs.readFile(preserved, "utf8")).resolves.toBe("data");
	}
});

it("recovers the verified static workspace and incomplete mux after a crash, preserving other files", async () => {
	const crashed = await createStaticExportWorkspace();
	const live = await createStaticExportWorkspace();
	const nested = path.join(crashed.scratch, "encoder");
	await fs.mkdir(nested);
	await fs.writeFile(path.join(nested, "chunk.mp4"), "chunk");
	for (const name of ["video.mp4", "video-final.mp4", "notes.txt"]) {
		await fs.writeFile(path.join(crashed.directory, name), name);
	}
	await fs.writeFile(path.join(live.directory, "video.mp4"), "live");
	const source = path.join(tempRoot, "recording.mp4");
	await fs.writeFile(source, "original");
	// A real departed process exercises Windows and POSIX process-liveness semantics.
	const { stdout } = await promisify(execFile)(process.execPath, ["-p", "process.pid"], {
		windowsHide: true,
	});
	const deadPid = Number(stdout.trim());
	const deadJournal = path.join(journalDirectory, `${deadPid}-${randomUUID()}.json`);
	await fs.rename(crashed.journal, deadJournal);
	const decoy = path.join(tempRoot, "recordly-static-layout-FAKE12");
	await fs.mkdir(decoy);
	await fs.writeFile(path.join(decoy, "video.mp4"), "other");
	await fs.writeFile(
		path.join(journalDirectory, `${deadPid}-${randomUUID()}.json`),
		JSON.stringify({ workspace: { directory: decoy, identity: crashed.identity } }),
	);
	await recoverAbandonedExportTemps();
	for (const missing of [
		deadJournal,
		crashed.scratch,
		path.join(crashed.directory, "video.mp4"),
		path.join(crashed.directory, "video-final.mp4"),
	]) {
		await expect(fs.lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
	}
	expect(await fs.readdir(crashed.directory)).toEqual(["notes.txt"]);
	expect(await fs.readFile(source, "utf8")).toBe("original");
	expect(await fs.readFile(path.join(live.directory, "video.mp4"), "utf8")).toBe("live");
	expect(await fs.readFile(path.join(decoy, "video.mp4"), "utf8")).toBe("other");
});

it("retains crash ownership across handoff until the completed file is discarded", async () => {
	const workspace = await createStaticExportWorkspace();
	const output = path.join(workspace.directory, "video-final.mp4");
	await fs.writeFile(output, "complete");
	await fs.rmdir(workspace.scratch);
	await registerOwnedExportPath(
		output,
		{ rendererId: 17, sessionDir: workspace.directory },
		workspace.journal,
	);
	expect(await fs.readdir(journalDirectory)).toEqual([path.basename(workspace.journal)]);
	expect(await discardOwnedExportPath(output)).toBe(true);
	await expect(fs.stat(workspace.directory)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await fs.readdir(journalDirectory)).toEqual([]);
});
