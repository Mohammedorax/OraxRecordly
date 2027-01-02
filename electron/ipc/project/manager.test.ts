import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("local media path policy", () => {
	let tempRoot: string;
	let appDataPath: string;
	let userDataPath: string;
	let tempPath: string;
	let appPath: string;
	const handle = vi.fn();

	beforeEach(async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-media-policy-"));
		appDataPath = path.join(tempRoot, "AppData");
		userDataPath = path.join(tempRoot, "UserData");
		tempPath = path.join(tempRoot, "Temp");
		appPath = path.join(tempRoot, "App");

		await Promise.all(
			[appDataPath, userDataPath, tempPath, appPath].map((dirPath) =>
				fs.mkdir(dirPath, { recursive: true }),
			),
		);

		vi.resetModules();
		handle.mockClear();
		vi.doMock("electron", () => ({
			ipcMain: { handle },
			app: {
				isPackaged: false,
				getAppPath: () => appPath,
				getPath: (name: string) => {
					if (name === "appData") return appDataPath;
					if (name === "userData") return userDataPath;
					if (name === "temp") return tempPath;
					return tempRoot;
				},
				setPath: () => undefined,
			},
		}));
	});

	afterEach(async () => {
		vi.resetModules();
		vi.doUnmock("electron");
		vi.doUnmock("../../mediaServer");
		if (tempRoot) {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	it("copies a verified local save under a fresh identity without overwriting previous checkpoints", async () => {
		const { registerProjectHandlers } = await import("../register/project");
		const { getProjectsDir } = await import("./manager");
		registerProjectHandlers();
		const copy = handle.mock.calls.find(
			([channel]) => channel === "checkpoint-library-project",
		)?.[1];
		const dir = await getProjectsDir();
		const target = path.join(dir, "demo.recordly");
		const original = JSON.stringify({
			version: 1,
			projectId: "abc",
			videoPath: "old.mp4",
			editor: { padding: 12 },
		});
		await fs.writeFile(target, original);
		const results = await Promise.all([copy({}, target), copy({}, target)]);
		expect(new Set(results.map((r) => r.name)).size).toBe(2);
		for (const r of results) {
			expect(r.success).toBe(true);
			const project = JSON.parse(
				await fs.readFile(path.join(dir, r.name + ".recordly"), "utf8"),
			);
			expect(project.projectId).not.toBe("abc");
			expect(project.editor.padding).toBe(12);
		}
		expect(await fs.readFile(target, "utf8")).toBe(original);
		expect((await copy({}, path.join(dir, "..", "demo.recordly"))).success).toBe(false);
		await fs.writeFile(target, "{");
		expect((await copy({}, target)).success).toBe(false);
	});

	it("keeps the only backup intact when saving a different project under its name", async () => {
		const { registerProjectHandlers } = await import("../register/project");
		const { getProjectsDir } = await import("./manager");
		registerProjectHandlers();
		const save = handle.mock.calls.find(
			([channel]) => channel === "save-project-file-named",
		)?.[1];
		const target = path.join(await getProjectsDir(), "demo.recordly");
		const backup = JSON.stringify({ version: 1, videoPath: "old.mp4", editor: {} });
		await fs.writeFile(`${target}.bak`, backup);
		const result = await save({}, { version: 1, videoPath: "new.mp4", editor: {} }, "demo");
		expect(result).toMatchObject({ success: false, message: expect.stringMatching(/backup/i) });
		await expect(fs.readFile(`${target}.bak`, "utf8")).resolves.toBe(backup);
		await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each([
		"autosave",
		"rename",
	] as const)("refuses to overwrite or delete a replaced project during %s", async (action) => {
		const { registerProjectHandlers } = await import("../register/project");
		const { getProjectsDir } = await import("./manager");
		const state = await import("../state");
		registerProjectHandlers();
		const handlers = new Map(handle.mock.calls.map(([name, fn]) => [name, fn]));
		const dir = await getProjectsDir();
		const source = path.join(dir, "Original.recordly");
		const edited = { version: 1, projectId: "first", videoPath: "same.mp4", editor: {} };
		const replacement = JSON.stringify({ ...edited, projectId: "different" });
		state.setCurrentProjectPath(source);
		await fs.writeFile(source, replacement);
		await fs.writeFile(`${source}.bak`, "previous generation");
		const result =
			action === "autosave"
				? await handlers.get("save-project-file")({}, edited, "Original", source)
				: await handlers.get("save-project-file-named")(
						{},
						edited,
						"Renamed",
						null,
						"rename",
					);
		expect(result.success).toBe(false);
		expect(state.currentProjectPath).toBe(source);
		expect(await fs.readFile(source, "utf8")).toBe(replacement);
		expect(await fs.readFile(`${source}.bak`, "utf8")).toBe("previous generation");
		await expect(fs.stat(path.join(dir, "Renamed.recordly"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("retains the recoverable backup if the open project becomes invalid before autosave", async () => {
		const { registerProjectHandlers } = await import("../register/project");
		const { getProjectsDir } = await import("./manager");
		const state = await import("../state");
		registerProjectHandlers();
		const save = handle.mock.calls.find(([channel]) => channel === "save-project-file")?.[1];
		const source = path.join(await getProjectsDir(), "demo.recordly");
		const edited = { version: 1, projectId: "first", videoPath: "same.mp4", editor: {} };
		state.setCurrentProjectPath(source);
		await fs.writeFile(source, '{"projectId":"first"}');
		await fs.writeFile(`${source}.bak`, JSON.stringify(edited));
		expect((await save({}, edited, "demo", source)).success).toBe(false);
		expect(await fs.readFile(`${source}.bak`, "utf8")).toBe(JSON.stringify(edited));
		expect(await fs.readFile(source, "utf8")).toBe('{"projectId":"first"}');
	});

	it("upgrades a legacy project's identity and preserves subsequent saves", async () => {
		const { registerProjectHandlers } = await import("../register/project");
		const { getProjectsDir } = await import("./manager");
		const state = await import("../state");
		registerProjectHandlers();
		const save = handle.mock.calls.find(([channel]) => channel === "save-project-file")?.[1];
		const source = path.join(await getProjectsDir(), "legacy.recordly");
		const legacy = { version: 1, videoPath: "same.mp4", editor: {} };
		state.setCurrentProjectPath(source);
		await fs.writeFile(source, JSON.stringify(legacy));
		const first = await save({}, legacy, "legacy", source);
		expect(first.success).toBe(true);
		const next = { ...legacy, projectId: first.projectId, editor: { padding: 10 } };
		expect((await save({}, next, "legacy", source)).success).toBe(true);
		expect(JSON.parse(await fs.readFile(source, "utf8"))).toEqual(next);
		expect(JSON.parse(await fs.readFile(`${source}.bak`, "utf8"))).toEqual({
			...legacy,
			projectId: first.projectId,
		});
	});

	it("retains the recovery generation under the new name when renaming from the editor", async () => {
		const { registerProjectHandlers } = await import("../register/project");
		const { getProjectsDir } = await import("./manager");
		const state = await import("../state");
		registerProjectHandlers();
		const save = handle.mock.calls.find(
			([channel]) => channel === "save-project-file-named",
		)?.[1];
		const dir = await getProjectsDir();
		const source = path.join(dir, "Old.recordly");
		const target = path.join(dir, "New.recordly");
		const current = { version: 1, projectId: "id", videoPath: "same.mp4", editor: {} };
		const previous = JSON.stringify({ ...current, editor: { padding: 25 } });
		state.setCurrentProjectPath(source);
		await fs.writeFile(source, JSON.stringify(current));
		await fs.writeFile(`${source}.bak`, previous);
		const result = await save({}, current, "New", null, "rename");
		expect(result.success).toBe(true);
		expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual(current);
		expect(await fs.readFile(`${target}.bak`, "utf8")).toBe(previous);
		await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.stat(`${source}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("reads library previews without switching the active project and rejects unknown projects", async () => {
		vi.doMock("../../mediaServer", () => ({
			getMediaServerBaseUrl: () => "http://127.0.0.1:1234",
			buildMediaUrl: (base: string, file: string) =>
				`${base}/media?path=${encodeURIComponent(file)}`,
		}));
		const manager = await import("./manager");
		const state = await import("../state");
		const source = path.join(tempRoot, "video.mp4");
		await fs.writeFile(source, "video");
		const projectsDir = await manager.getProjectsDir();
		const projectPath = path.join(projectsDir, "preview.recordly");
		await fs.writeFile(
			projectPath,
			JSON.stringify({ version: 1, videoPath: source, editor: {} }),
		);
		state.setCurrentProjectPath("active.recordly");
		state.setCurrentVideoPath("active.mp4");
		const result = await manager.readProjectPreview(projectPath);
		expect(result.videoUrl).toContain(encodeURIComponent(source));
		expect(state.currentProjectPath).toBe("active.recordly");
		expect(state.currentVideoPath).toBe("active.mp4");
		await expect(
			manager.readProjectPreview(path.join(tempRoot, "unknown.recordly")),
		).rejects.toThrow("not in the library");
	});

	it("validates only the selected library preview and leaves recent metadata untouched", async () => {
		vi.doMock("../../mediaServer", () => ({
			getMediaServerBaseUrl: () => "http://127.0.0.1:1234",
			buildMediaUrl: () => "/media",
		}));
		const manager = await import("./manager");
		const dir = await manager.getProjectsDir();
		const videoPath = path.join(tempRoot, "example.mp4");
		const data = JSON.stringify({ version: 1, videoPath, editor: {} });
		const selected = path.join(dir, "selected.recordly");
		const other = path.join(dir, "other.recordly");
		const external = path.join(tempRoot, "external.openscreen");
		const unlisted = path.join(tempRoot, "unlisted.recordly");
		const invalid = path.join(dir, "other.txt");
		await fs.writeFile(videoPath, "video");
		for (const candidate of [selected, other, external, unlisted, invalid])
			await fs.writeFile(candidate, data);
		await manager.saveRecentProjectPaths([external]);
		const open = vi.spyOn(fs, "open");
		try {
			await manager.readProjectPreview(selected);
			await manager.readProjectPreview(external);
			expect(open).not.toHaveBeenCalledWith(manager.getProjectThumbnailPath(other), "r");
			expect(await manager.loadRecentProjectPaths()).toEqual([external]);
			for (const file of [unlisted, invalid, path.join(dir, "SELECTED.recordly")]) {
				await expect(manager.readProjectPreview(file)).rejects.toThrow(
					"not in the library",
				);
			}
			await fs.unlink(external);
			await expect(manager.readProjectPreview(external)).rejects.toThrow(
				"not in the library",
			);
			const externalFolder = path.join(tempRoot, "external-folder");
			const linkedFolder = path.join(dir, "linked");
			await fs.mkdir(externalFolder);
			await fs.writeFile(path.join(externalFolder, "nested.recordly"), data);
			await fs.symlink(
				externalFolder,
				linkedFolder,
				process.platform === "win32" ? "junction" : "dir",
			);
			await expect(
				manager.readProjectPreview(path.join(linkedFolder, "nested.recordly")),
			).rejects.toThrow("not in the library");
			const alias = path.join(dir, "link.recordly");
			try {
				await fs.symlink(unlisted, alias);
			} catch (error) {
				if (
					process.platform === "win32" &&
					(error as NodeJS.ErrnoException).code === "EPERM"
				)
					return;
				throw error;
			}
			await expect(manager.readProjectPreview(alias)).rejects.toThrow("not in the library");
		} finally {
			open.mockRestore();
		}
	});

	it("rejects existing media files outside allowed directories until they are approved", async () => {
		const downloadsPath = path.join(tempRoot, "Downloads");
		const exportPath = path.join(downloadsPath, "export-test.mp4");
		await fs.mkdir(downloadsPath, { recursive: true });
		await fs.writeFile(exportPath, "test-video");

		const { isAllowedLocalMediaPath, rememberApprovedLocalReadPath } = await import(
			"./manager"
		);

		await expect(isAllowedLocalMediaPath(exportPath)).resolves.toBe(false);

		await rememberApprovedLocalReadPath(exportPath);

		await expect(isAllowedLocalMediaPath(exportPath)).resolves.toBe(true);
	});

	it("rejects missing media files outside the allowed directories", async () => {
		const missingPath = path.join(tempRoot, "Downloads", "missing.mp4");
		const { isAllowedLocalMediaPath } = await import("./manager");

		await expect(isAllowedLocalMediaPath(missingPath)).resolves.toBe(false);
	});

	it("allows approved media paths before the file exists", async () => {
		const pendingExportPath = path.join(tempRoot, "Downloads", "pending-export.mp4");
		const { isAllowedLocalMediaPath, rememberApprovedLocalReadPath } = await import(
			"./manager"
		);

		await rememberApprovedLocalReadPath(pendingExportPath);

		await expect(isAllowedLocalMediaPath(pendingExportPath)).resolves.toBe(true);
	});

	it("approves media-server access for approved external files resolved through the URL policy", async () => {
		const downloadsPath = path.join(tempRoot, "Downloads");
		const videoPath = path.join(downloadsPath, "external-video.mp4");
		await fs.mkdir(downloadsPath, { recursive: true });
		await fs.writeFile(videoPath, "test-video");
		const resolvedVideoPath = await fs.realpath(videoPath);

		const { resolveApprovedLocalMediaPath, rememberApprovedLocalReadPath } = await import(
			"./manager"
		);
		const { isAllowedMediaPath } = await import("../../mediaServer");

		// Unapproved external paths are rejected before they ever reach the media server.
		expect(isAllowedMediaPath(videoPath)).toBe(false);
		await expect(resolveApprovedLocalMediaPath(videoPath)).resolves.toBeNull();

		// Once the user opts in (via dialog/export/etc.) the path is approved.
		await rememberApprovedLocalReadPath(videoPath);

		await expect(resolveApprovedLocalMediaPath(videoPath)).resolves.toBe(resolvedVideoPath);
		expect(isAllowedMediaPath(videoPath)).toBe(true);
	});

	it("rejects existing non-media files when resolving local media URLs", async () => {
		const downloadsPath = path.join(tempRoot, "Downloads");
		const textPath = path.join(downloadsPath, "notes.txt");
		await fs.mkdir(downloadsPath, { recursive: true });
		await fs.writeFile(textPath, "not media");

		const { resolveApprovedLocalMediaPath } = await import("./manager");
		const { isAllowedMediaPath } = await import("../../mediaServer");

		await expect(resolveApprovedLocalMediaPath(textPath)).resolves.toBeNull();
		expect(isAllowedMediaPath(textPath)).toBe(false);
	});

	it("rejects symlinks under allowed prefixes that point outside the allowlist", async () => {
		const outsideTarget = path.join(tempRoot, "outside-secret.mp4");
		const symlinkInsideUserData = path.join(userDataPath, "shortcut-to-secret.mp4");
		await fs.writeFile(outsideTarget, "secret-bytes");

		try {
			await fs.symlink(outsideTarget, symlinkInsideUserData);
		} catch (error) {
			// Windows requires Developer Mode or admin to create file symlinks. If
			// we can't create one, the bypass we're guarding against also can't be
			// crafted on this machine, so skipping is safe.
			if ((error as NodeJS.ErrnoException).code === "EPERM") {
				return;
			}
			throw error;
		}

		const { isAllowedLocalMediaPath, resolveApprovedLocalMediaPath } = await import(
			"./manager"
		);

		await expect(isAllowedLocalMediaPath(symlinkInsideUserData)).resolves.toBe(false);
		await expect(resolveApprovedLocalMediaPath(symlinkInsideUserData)).resolves.toBeNull();
	});

	it("preserves an existing project thumbnail when no replacement is provided", async () => {
		const projectPath = path.join(tempRoot, "Projects", "demo.recordly");
		const thumbnailDataUrl = `data:image/png;base64,${Buffer.from("png-thumbnail").toString("base64")}`;
		await fs.mkdir(path.dirname(projectPath), { recursive: true });

		const { getProjectThumbnailPath, saveProjectThumbnail } = await import("./manager");
		const thumbnailPath = getProjectThumbnailPath(projectPath);

		await saveProjectThumbnail(projectPath, thumbnailDataUrl);
		await saveProjectThumbnail(projectPath, undefined);

		await expect(fs.readFile(thumbnailPath, "utf8")).resolves.toBe("png-thumbnail");
	});

	it("lists and opens a project even when recent history cannot be written", async () => {
		const manager = await import("./manager");
		const { RECENT_PROJECTS_FILE } = await import("../constants");
		const state = await import("../state");
		const projectsDir = await manager.getProjectsDir();
		const projectPath = path.join(projectsDir, "saved.recordly");
		const videoPath = path.join(tempRoot, "saved.mp4");
		await fs.mkdir(RECENT_PROJECTS_FILE, { recursive: true });
		await fs.writeFile(videoPath, "video");
		await fs.writeFile(projectPath, JSON.stringify({ version: 1, videoPath, editor: {} }));

		const library = await manager.listProjectLibraryEntries();
		expect(library.entries.map((entry) => entry.path)).toEqual([projectPath]);
		await manager.loadProjectFromPath(projectPath);
		expect(state.currentProjectPath).toBe(projectPath);
		expect(state.currentVideoPath).toBe(videoPath);
	});

	it("retains the edits from another editor without overwriting its project or history", async () => {
		const { registerProjectHandlers } = await import("../register/project");
		const manager = await import("./manager");
		registerProjectHandlers();
		const handlers = new Map(handle.mock.calls.map(([name, handler]) => [name, handler]));
		const directory = await manager.getProjectsDir();
		const source = path.join(directory, "shared.recordly");
		const videoPath = path.join(tempRoot, "video.mp4");
		const project = { version: 1, projectId: "shared", videoPath, editor: { padding: 1 } };
		await fs.writeFile(videoPath, "test");
		await fs.writeFile(source, JSON.stringify(project));
		const first = { sender: {} },
			second = { sender: {} };
		for (const owner of [first, second]) {
			expect((await handlers.get("open-project-file-at-path")(owner, source)).success).toBe(
				true,
			);
		}
		const save = handlers.get("save-project-file");
		const edited = { ...project, editor: { padding: 2 } };
		expect((await save(first, edited, "demo", source)).success).toBe(true);
		const stale = { ...project, editor: { padding: 3 } };
		expect((await save(second, stale, "demo", source)).success).toBe(false);
		expect(JSON.parse(await fs.readFile(source, "utf8"))).toEqual(edited);
		expect(JSON.parse(await fs.readFile(source + ".bak", "utf8"))).toEqual(project);
		const recovered = JSON.parse(
			await fs.readFile(path.join(directory, "Recovered Project.recordly"), "utf8"),
		);
		expect(recovered.editor).toEqual(stale.editor);
		expect(recovered.projectId).not.toBe(stale.projectId);
		expect((await save(first, project, "demo", source)).success).toBe(true);
	});

	it("recovers a verified historical generation when both primary and backup are corrupt", async () => {
		const manager = await import("./manager");
		const { checkpointProject } = await import("./projectHistory");
		const directory = await manager.getProjectsDir();
		const source = path.join(directory, "damaged.recordly");
		const videoPath = path.join(tempRoot, "valid.mp4");
		const project = { version: 1, projectId: "demo", videoPath, editor: { padding: 23 } };
		await fs.writeFile(videoPath, "test");
		await fs.writeFile(source, "{damaged");
		await fs.writeFile(source + ".bak", "{bad");
		vi.spyOn(fs, "statfs").mockResolvedValueOnce({ bavail: 10_000_000, bsize: 4096 } as Awaited<
			ReturnType<typeof fs.statfs>
		>);
		try {
			await checkpointProject(source, JSON.stringify(project));
		} finally {
			vi.mocked(fs.statfs).mockRestore();
		}
		const confirm = vi.fn(async () => true);
		const result = await manager.openProjectWithBackupRecovery(source, confirm);
		expect(confirm).toHaveBeenCalledOnce();
		expect(result).toMatchObject({ success: true, project: { editor: project.editor } });
		expect(await fs.readFile(source, "utf8")).toBe("{damaged");
		expect(await fs.readFile(source + ".bak", "utf8")).toBe("{bad");
	});

	it("recovers a corrupt primary as a new project only after confirmation", async () => {
		const manager = await import("./manager");
		const state = await import("../state");
		const projectsDir = await manager.getProjectsDir();
		const projectPath = path.join(projectsDir, "damaged.recordly");
		const backupPath = `${projectPath}.bak`;
		const videoPath = path.join(tempRoot, "saved.mp4");
		const backup = { version: 1, projectId: "original", videoPath, editor: {} };
		const backupContents = `\uFEFF${JSON.stringify(backup)}`;
		await fs.writeFile(videoPath, "video");
		await fs.writeFile(projectPath, "{broken");
		await fs.writeFile(backupPath, backupContents);
		await fs.writeFile(path.join(projectsDir, "Recovered Project.recordly"), "existing");
		state.setCurrentProjectPath("active.recordly");

		const decline = vi.fn(async () => false);
		await expect(manager.openProjectWithBackupRecovery(projectPath, decline)).resolves.toEqual({
			success: false,
			canceled: true,
		});
		expect(decline).toHaveBeenCalledWith("damaged.recordly", false, expect.any(Date));
		expect(state.currentProjectPath).toBe("active.recordly");
		await expect(fs.readdir(projectsDir)).resolves.toHaveLength(3);

		const recoveredPath = path.join(projectsDir, "Recovered Project 1.recordly");
		await expect(
			manager.openProjectWithBackupRecovery(projectPath, async () => true),
		).resolves.toMatchObject({ success: true, path: recoveredPath });
		const recovered = JSON.parse(await fs.readFile(recoveredPath, "utf8"));
		expect(recovered).toEqual({ ...backup, projectId: expect.any(String) });
		expect(recovered.projectId).not.toBe(backup.projectId);
		expect(state.currentProjectPath).toBe(recoveredPath);
		await expect(fs.readFile(projectPath, "utf8")).resolves.toBe("{broken");
		await expect(fs.readFile(backupPath, "utf8")).resolves.toBe(backupContents);
	});

	it("opens the healthy primary without presenting recovery and handles explicitly selected orphan backups", async () => {
		const manager = await import("./manager");
		const projectsDir = await manager.getProjectsDir();
		const projectPath = path.join(projectsDir, "Recovered Project.recordly");
		const backupPath = `${projectPath}.bak`;
		const videoPath = path.join(tempRoot, "saved.mp4");
		const contents = JSON.stringify({ version: 1, videoPath, editor: {} });
		await fs.writeFile(videoPath, "video");
		await fs.writeFile(projectPath, contents);
		await fs.writeFile(backupPath, contents);
		const confirm = vi.fn(async () => true);

		await expect(
			manager.openProjectWithBackupRecovery(projectPath, confirm),
		).resolves.toMatchObject({
			success: true,
			path: projectPath,
		});
		expect(confirm).not.toHaveBeenCalled();
		await fs.unlink(projectPath);

		await expect(
			manager.openProjectWithBackupRecovery(backupPath, confirm, true),
		).resolves.toMatchObject({
			success: true,
			path: path.join(projectsDir, "Recovered Project 1.recordly"),
		});
		expect(confirm).toHaveBeenCalledWith("Recovered Project.recordly", true, expect.any(Date));
		await expect(fs.stat(projectPath)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.readFile(backupPath, "utf8")).resolves.toBe(contents);
	});

	it("recovers a valid backup for relinking when its recording is missing", async () => {
		const manager = await import("./manager");
		const projectPath = path.join(tempRoot, "damaged.recordly");
		const videoPath = path.join(tempRoot, "missing.mp4");
		await fs.writeFile(projectPath, "{broken");
		await fs.writeFile(
			`${projectPath}.bak`,
			JSON.stringify({ version: 1, videoPath, editor: {} }),
		);
		const confirm = vi.fn(async () => true);
		await expect(
			manager.openProjectWithBackupRecovery(projectPath, confirm),
		).resolves.toMatchObject({
			success: false,
			code: "media-missing",
			path: expect.stringContaining("Recovered Project"),
		});
		expect(confirm).toHaveBeenCalledOnce();
	});

	it("loads project files that start with a UTF-8 byte order mark", async () => {
		const videoPath = path.join(tempPath, "recording.mp4");
		const projectPath = path.join(tempPath, "recording.recordly");
		await fs.writeFile(videoPath, "test-video");
		await fs.writeFile(
			projectPath,
			`\uFEFF${JSON.stringify({
				version: 1,
				videoPath,
				editor: {},
			})}`,
			"utf-8",
		);

		const { loadProjectFromPath } = await import("./manager");

		const result = await loadProjectFromPath(projectPath);
		expect(result.success).toBe(true);
		expect(result.path).toBe(projectPath);
		expect(result.project).toMatchObject({ videoPath });
	});

	it("keeps a project in recent files when its recording is missing", async () => {
		const { loadProjectFromPath, loadRecentProjectPaths, rememberRecentProject } = await import(
			"./manager"
		);
		const missingVideoPath = path.join(tempRoot, "gone", "recording.mp4");
		const projectPath = path.join(tempPath, "missing-media.recordly");
		await fs.writeFile(
			projectPath,
			JSON.stringify({ version: 1, videoPath: missingVideoPath, editor: {} }),
			"utf-8",
		);
		await rememberRecentProject(projectPath);
		expect(await loadRecentProjectPaths()).toContain(projectPath);

		const result = await loadProjectFromPath(projectPath);

		expect(result.success).toBe(false);
		expect(result.code).toBe("media-missing");
		expect(result.path).toBe(projectPath);
		expect(result.message).toContain(missingVideoPath);
		expect(await loadRecentProjectPaths()).toContain(projectPath);
	});

	it("relinks the original recording while keeping project edits and a backup", async () => {
		const { getProjectsDir, loadProjectFromPath, relinkProjectRecording } = await import(
			"./manager"
		);
		const { getProjectBackupPath } = await import("./atomicSave");
		const videoPath = path.join(tempRoot, "missing.mp4");
		const replacement = path.join(tempRoot, "new location.mp4");
		const invalidReplacement = path.join(tempRoot, "invalid.mp4");
		const projectPath = path.join(await getProjectsDir(), "relink.recordly");
		const document = {
			version: 1,
			projectId: "relink-id",
			videoPath,
			editor: { zoomRegions: [] },
		};
		await fs.writeFile(projectPath, JSON.stringify(document));
		await fs.copyFile(path.resolve("tests/ui/fixtures/preview.mp4"), replacement);
		await fs.writeFile(invalidReplacement, "not a video");

		await expect(relinkProjectRecording(projectPath, videoPath, tempRoot)).rejects.toThrow();
		await expect(
			relinkProjectRecording(projectPath, videoPath, invalidReplacement),
		).rejects.toThrow();
		await expect(
			relinkProjectRecording(projectPath, path.join(tempRoot, "other.mp4"), replacement),
		).rejects.toThrow("recording path changed");
		expect(JSON.parse(await fs.readFile(projectPath, "utf8"))).toEqual(document);

		const updated = { ...document, videoPath: await fs.realpath(replacement) };
		await expect(
			relinkProjectRecording(projectPath, videoPath, replacement),
		).resolves.toMatchObject({
			success: true,
			project: updated,
		});
		expect(JSON.parse(await fs.readFile(getProjectBackupPath(projectPath), "utf8"))).toEqual(
			document,
		);
		await expect(loadProjectFromPath(projectPath)).resolves.toMatchObject({
			success: true,
			project: updated,
		});
	});

	it("rejects invalid project payloads before approving media paths", async () => {
		const downloadsPath = path.join(tempRoot, "Downloads");
		const videoPath = path.join(downloadsPath, "recording.mp4");
		const projectPath = path.join(tempPath, "invalid.recordly");
		await fs.mkdir(downloadsPath, { recursive: true });
		await fs.writeFile(videoPath, "test-video");
		await fs.writeFile(
			projectPath,
			JSON.stringify({
				videoPath,
				editor: {},
			}),
			"utf-8",
		);

		const { loadProjectFromPath, resolveApprovedLocalMediaPath } = await import("./manager");

		const result = await loadProjectFromPath(projectPath);
		expect(result.success).toBe(false);
		expect(result.message).toBe("Invalid project file format");
		await expect(resolveApprovedLocalMediaPath(videoPath)).resolves.toBeNull();
	});

	it("approves editor audioRegions audioPath entries when loading a project", async () => {
		const downloadsPath = path.join(tempRoot, "Downloads");
		const videoPath = path.join(tempPath, "recording.mp4");
		const audioPath = path.join(downloadsPath, "music.ogg");
		const projectPath = path.join(tempPath, "recording.recordly");
		await fs.mkdir(downloadsPath, { recursive: true });
		await fs.writeFile(videoPath, "test-video");
		await fs.writeFile(audioPath, "test-audio");
		await fs.writeFile(
			projectPath,
			JSON.stringify({
				version: 1,
				videoPath,
				editor: {
					audioRegions: [{ id: "a1", startMs: 0, endMs: 1000, audioPath, volume: 1 }],
				},
			}),
			"utf-8",
		);

		const { loadProjectFromPath, resolveApprovedLocalMediaPath } = await import("./manager");
		const resolvedAudioPath = await fs.realpath(audioPath);

		const result = await loadProjectFromPath(projectPath);
		expect(result.success).toBe(true);
		await expect(resolveApprovedLocalMediaPath(audioPath)).resolves.toBe(resolvedAudioPath);
	});

	describe("allowlist canonicalization", () => {
		let outsideRoot: string;

		beforeEach(async () => {
			// A sibling of the mocked temp root, so it is inside no allowed prefix.
			outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-outside-"));
		});

		afterEach(async () => {
			if (outsideRoot) {
				await fs.rm(outsideRoot, { recursive: true, force: true });
			}
		});

		it("resolves the OS temp root alias without trusting links out of it", async () => {
			const realTemp = tempPath;
			tempPath = path.join(tempRoot, "temp-alias");
			await fs.symlink(realTemp, tempPath, "junction");
			await fs.writeFile(path.join(realTemp, "clip.mp4"), "video");
			await fs.writeFile(path.join(outsideRoot, "clip.mp4"), "outside");
			await fs.symlink(outsideRoot, path.join(realTemp, "escape"), "junction");
			const { isAllowedLocalReadPath } = await import("./manager");
			expect(isAllowedLocalReadPath(path.join(realTemp, "clip.mp4"))).toBe(true);
			expect(isAllowedLocalReadPath(path.join(tempPath, "clip.mp4"))).toBe(true);
			expect(isAllowedLocalReadPath(path.join(tempPath, "escape", "clip.mp4"))).toBe(false);
		});

		it("accepts a readable file inside an allowed root and rejects one outside", async () => {
			const { isAllowedLocalReadPath } = await import("./manager");
			const allowedFile = path.join(tempPath, "clip.mp4");
			const outsideFile = path.join(outsideRoot, "clip.mp4");
			await fs.writeFile(allowedFile, "video");
			await fs.writeFile(outsideFile, "video");

			expect(isAllowedLocalReadPath(allowedFile)).toBe(true);
			expect(isAllowedLocalReadPath(outsideFile)).toBe(false);
		});

		it("accepts a path that only looks foreign: it resolves inside an allowed root", async () => {
			// Same class as a Windows 8.3 short name (`C:\Users\RUNNER~1\...`): the
			// lexical string is outside every allowed prefix, the real location is
			// inside one. This used to be rejected.
			const { isAllowedLocalReadPath } = await import("./manager");
			const linkedIntoAllowedRoot = path.join(outsideRoot, "into-temp");
			await fs.symlink(tempPath, linkedIntoAllowedRoot, "junction");
			const fileBehindLink = path.join(linkedIntoAllowedRoot, "clip.mp4");
			await fs.writeFile(path.join(tempPath, "clip.mp4"), "video");

			expect(isAllowedLocalReadPath(fileBehindLink)).toBe(true);
		});

		it("still rejects a link under an allowed root that points outside", async () => {
			const { isAllowedLocalReadPath } = await import("./manager");
			const secretFile = path.join(outsideRoot, "secret.mp4");
			await fs.writeFile(secretFile, "video");
			const escapingLink = path.join(tempPath, "escape");
			await fs.symlink(outsideRoot, escapingLink, "junction");

			expect(isAllowedLocalReadPath(path.join(escapingLink, "secret.mp4"))).toBe(false);
		});

		it("falls back to the lexical path for files that do not exist yet", async () => {
			const { isAllowedLocalReadPath } = await import("./manager");

			expect(isAllowedLocalReadPath(path.join(tempPath, "pending-export.mp4"))).toBe(true);
			expect(isAllowedLocalReadPath(path.join(outsideRoot, "pending-export.mp4"))).toBe(
				false,
			);
		});
	});
});
