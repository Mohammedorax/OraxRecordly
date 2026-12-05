import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { journalExportTemp, recoverAbandonedExportTemps } from "./exportTempJournal";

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
