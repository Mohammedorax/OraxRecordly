import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getProjectBackupPath, writeProjectFileAtomically } from "./atomicSave";

describe("writeProjectFileAtomically", () => {
	let tempDir: string;
	let projectPath: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-atomic-project-"));
		projectPath = path.join(tempDir, "demo.recordly");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it.each([
		"source",
		"backup",
	])("retains the original backup when %s changes during the copy", async (changed) => {
		await fs.writeFile(projectPath, "valid");
		const backup = getProjectBackupPath(projectPath);
		await fs.writeFile(backup, "good backup");
		const copy = fs.copyFile.bind(fs);
		vi.spyOn(fs, "copyFile").mockImplementationOnce(async (source, destination, flags) => {
			await copy(source, destination, flags);
			await fs.writeFile(changed === "source" ? source : destination, "damaged");
		});
		await expect(
			writeProjectFileAtomically(projectPath, "next", async () => "valid"),
		).rejects.toThrow();
		expect(await fs.readFile(backup, "utf8")).toBe("good backup");
		expect(await fs.readFile(projectPath, "utf8")).toBe(
			changed === "source" ? "damaged" : "valid",
		);
		await expectNoTemporaryArtifacts();
	});

	async function expectNoTemporaryArtifacts() {
		const entries = await fs.readdir(tempDir);
		expect(entries.filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
	}

	it("commits a complete new project without creating a backup", async () => {
		await writeProjectFileAtomically(projectPath, '{"version":1}');

		await expect(fs.readFile(projectPath, "utf-8")).resolves.toBe('{"version":1}');
		await expect(fs.access(getProjectBackupPath(projectPath))).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expectNoTemporaryArtifacts();
	});

	it("preserves the only backup when a new save would reuse its name", async () => {
		const backup = getProjectBackupPath(projectPath);
		await fs.writeFile(backup, '{"version":1,"name":"recover me"}');

		await expect(writeProjectFileAtomically(projectPath, '{"version":1}')).rejects.toThrow(
			/backup/i,
		);

		await expect(fs.access(projectPath)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.readFile(backup, "utf8")).resolves.toBe(
			'{"version":1,"name":"recover me"}',
		);
		await expectNoTemporaryArtifacts();
	});

	it("preserves the previous complete generation before replacement", async () => {
		await writeProjectFileAtomically(projectPath, '{"version":1,"name":"old"}');
		await writeProjectFileAtomically(projectPath, '{"version":1,"name":"new"}');

		await expect(fs.readFile(projectPath, "utf-8")).resolves.toBe('{"version":1,"name":"new"}');
		await expect(fs.readFile(getProjectBackupPath(projectPath), "utf-8")).resolves.toBe(
			'{"version":1,"name":"old"}',
		);
		await expectNoTemporaryArtifacts();
	});

	it("keeps the active generation unchanged when backup commit fails", async () => {
		await writeProjectFileAtomically(projectPath, '{"version":1,"name":"old"}');
		await fs.mkdir(getProjectBackupPath(projectPath));

		await expect(
			writeProjectFileAtomically(projectPath, '{"version":1,"name":"new"}'),
		).rejects.toBeDefined();

		await expect(fs.readFile(projectPath, "utf-8")).resolves.toBe('{"version":1,"name":"old"}');
		await expectNoTemporaryArtifacts();

		await fs.rm(getProjectBackupPath(projectPath), { recursive: true });
		await writeProjectFileAtomically(projectPath, '{"version":1,"name":"retry"}');
		await expect(fs.readFile(projectPath, "utf-8")).resolves.toBe(
			'{"version":1,"name":"retry"}',
		);
		await expect(fs.readFile(getProjectBackupPath(projectPath), "utf-8")).resolves.toBe(
			'{"version":1,"name":"old"}',
		);
		await expectNoTemporaryArtifacts();
	});

	it("serializes overlapping writes to the same project", async () => {
		await writeProjectFileAtomically(projectPath, '{"revision":1}');

		// Each call enters the queue synchronously before its first await, preserving invocation order.
		await Promise.all([
			writeProjectFileAtomically(projectPath, '{"revision":2}'),
			writeProjectFileAtomically(projectPath, '{"revision":3}'),
		]);

		await expect(fs.readFile(projectPath, "utf-8")).resolves.toBe('{"revision":3}');
		await expect(fs.readFile(getProjectBackupPath(projectPath), "utf-8")).resolves.toBe(
			'{"revision":2}',
		);
		await expectNoTemporaryArtifacts();
	});

	it("checks an overlapping writer against the newly committed project before replacing it", async () => {
		const requireUnusedName = async () => {
			if ((await fs.readdir(tempDir)).includes(path.basename(projectPath))) {
				throw new Error("Project name already in use");
			}
		};
		const first = writeProjectFileAtomically(
			projectPath,
			'{"projectId":"first"}',
			requireUnusedName,
		);
		const second = writeProjectFileAtomically(
			projectPath,
			'{"projectId":"second"}',
			requireUnusedName,
		);
		await expect(Promise.allSettled([first, second])).resolves.toMatchObject([
			{ status: "fulfilled" },
			{ status: "rejected", reason: { message: "Project name already in use" } },
		]);
		await expect(fs.readFile(projectPath, "utf-8")).resolves.toBe('{"projectId":"first"}');
		await expectNoTemporaryArtifacts();
	});

	it.skipIf(process.platform === "win32")(
		"preserves exact project permission bits despite the process umask",
		async () => {
			await fs.writeFile(projectPath, '{"revision":1}', { mode: 0o666 });
			await fs.chmod(projectPath, 0o666);
			const previousUmask = process.umask(0o077);

			try {
				await writeProjectFileAtomically(projectPath, '{"revision":2}');
			} finally {
				process.umask(previousUmask);
			}

			expect((await fs.stat(projectPath)).mode & 0o777).toBe(0o666);
		},
	);
});
