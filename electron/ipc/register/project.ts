import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { BrowserWindow, dialog, ipcMain, shell, type WebContents } from "electron";
import { getDefaultRecordingsDir } from "../../appPaths";
import { buildMediaUrl, getMediaServerBaseUrl } from "../../mediaServer";
import { LEGACY_PROJECT_FILE_EXTENSIONS, PROJECT_FILE_EXTENSION } from "../constants";
import {
	getProjectBackupPath,
	ProjectBackupConflictError,
	preserveRenamedProjectBackup,
	queueProjectOperation,
	writeProjectFileAtomically,
} from "../project/atomicSave";
import { createUntitledProject } from "../project/createUntitledProject";
import {
	getProjectsDir,
	getProjectThumbnailPath,
	isLoadableProjectData,
	isPathInsideDirectory,
	isTrustedProjectPath,
	listProjectLibraryEntries,
	loadRecentProjectPaths,
	persistRecordingsDirectorySetting,
	readProjectPreview,
	rememberApprovedLocalReadPath,
	rememberRecentProject,
	replaceApprovedSessionLocalReadPaths,
	resolveApprovedLocalMediaPath,
	saveProjectThumbnail,
	saveRecentProjectPaths,
} from "../project/manager";
import { transferProjectHistory } from "../project/projectHistory";
import {
	editorProjectPath,
	forgetEditorProject,
	rememberEditorRename,
	rememberProjectRevision,
	revisionChanged,
} from "../project/projectRevision";
import { persistRecentMetadata } from "../project/recentMetadata";
import { openProjectWithRecoveryDialog, projectDialogLanguage } from "../project/recoveryDialog";
import {
	promptToRelinkProjectRecording,
	type RecordingRelinkLabels,
	rememberProjectPickedForRelink,
} from "../project/relinkRecording";
import { renameLibraryProject } from "../project/renameLibraryProject";
import { persistRecordingSessionManifest, resolveRecordingSession } from "../project/session";
import { trashLibraryProjects } from "../project/trashProjects";
import { discardRecordingImport, importRecording } from "../recording/importRecording";
import { listRecordings, setRecordingsRemoved } from "../recording/library";
import { getRecordingThumbnail } from "../recording/thumbnail";
import {
	currentProjectPath,
	currentRecordingSession,
	currentVideoPath,
	setCurrentProjectPath,
	setCurrentRecordingSession,
	setCurrentVideoPath,
} from "../state";
import {
	approveUserPath,
	getRecordingsDir,
	getTelemetryPathForVideo,
	isAutoRecordingPath,
	normalizePath,
	normalizeVideoSourcePath,
	parseJsonWithByteOrderMark,
} from "../utils";

function normalizeBoolean(value: unknown, fallback = false): boolean {
	return typeof value === "boolean" ? value : fallback;
}

async function updateProjectThumbnail(projectPath: string, thumbnailDataUrl?: string | null) {
	try {
		await saveProjectThumbnail(projectPath, thumbnailDataUrl);
	} catch (error) {
		console.warn("Could not save project thumbnail", error);
	}
}

/**
 * Produces a filesystem-safe project base name without the project extension.
 */
function normalizeProjectSaveName(projectName?: string | null) {
	if (typeof projectName !== "string") {
		return null;
	}

	const trimmedName = projectName.trim();
	if (!trimmedName) {
		return null;
	}

	const withoutExtension = trimmedName.replace(
		new RegExp(`\\.${PROJECT_FILE_EXTENSION}$`, "i"),
		"",
	);
	const withoutInvalidFilesystemChars = withoutExtension.replace(/[<>:"/\\|?*]/g, "");
	const withoutControlChars = Array.from(withoutInvalidFilesystemChars)
		.filter((character) => character.charCodeAt(0) > 31)
		.join("");
	const sanitizedName = withoutControlChars
		.replace(/\s+/g, " ")
		.replace(/[. ]+$/g, "")
		.trim();

	return sanitizedName || null;
}

type NamedProjectSaveMode = "rename" | "copy";

function normalizeNamedProjectSaveMode(value: unknown): NamedProjectSaveMode {
	return value === "copy" ? "copy" : "rename";
}

/**
 * Extracts the persisted source video path from a saved project payload.
 */
function getProjectVideoPath(projectData: unknown) {
	if (!projectData || typeof projectData !== "object") {
		return null;
	}

	const candidate = projectData as { videoPath?: unknown };
	return typeof candidate.videoPath === "string" ? candidate.videoPath : null;
}

function getProjectId(projectData: unknown) {
	if (!projectData || typeof projectData !== "object") {
		return null;
	}

	const candidate = projectData as { projectId?: unknown };
	return typeof candidate.projectId === "string" && candidate.projectId.trim().length > 0
		? candidate.projectId
		: null;
}

function withProjectId(projectData: unknown, projectId: string) {
	if (!projectData || typeof projectData !== "object" || Array.isArray(projectData)) {
		return projectData;
	}

	return {
		...projectData,
		projectId,
	};
}

function ensureProjectDataHasProjectId(projectData: unknown) {
	const existingProjectId = getProjectId(projectData);
	if (existingProjectId) {
		return {
			projectId: existingProjectId,
			projectData,
		};
	}

	const projectId = randomUUID();
	return {
		projectId,
		projectData: withProjectId(projectData, projectId),
	};
}

async function resolveComparablePath(filePath: string) {
	return fs.realpath(filePath).catch(() => path.resolve(filePath));
}

class ProjectSaveConflictError extends Error {}

/**
 * A trusted path can be replaced while an editor is open. Check identity inside
 * the save queue, before rotating the previous file into the recovery slot.
 */
async function verifyProjectForSave(
	sender: WebContents,
	filePath: string,
	incoming: unknown,
	mode: "existing" | "named",
) {
	const conflict = new ProjectSaveConflictError(
		mode === "existing"
			? "The project changed or is unavailable. Use Save As to keep your edits."
			: "A different project already uses this name",
	);
	let raw: string;
	try {
		raw = await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (mode === "named" && (error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw conflict;
	}
	let saved: unknown;
	try {
		saved = parseJsonWithByteOrderMark(raw);
	} catch {
		throw conflict;
	}
	if (!isLoadableProjectData(saved)) throw conflict;
	if (mode === "existing" && revisionChanged(sender, filePath, saved)) {
		if (!isLoadableProjectData(incoming)) throw conflict;
		const copy = await createUntitledProject(
			await getProjectsDir(),
			JSON.stringify({ ...incoming, projectId: randomUUID() }, null, 2),
			"Recovered Project",
		);
		const name = `\u2068${path.basename(copy)}\u2069`;
		throw new ProjectSaveConflictError(
			projectDialogLanguage(sender) === "ar"
				? `تغيّر المشروع خارج هذه النافذة. حُفظت تعديلاتك في نسخة مستقلة: ${name}`
				: `The project changed outside this editor. Your edits were kept in a separate copy: ${name}`,
		);
	}
	const savedId = getProjectId(saved);
	if (savedId) {
		if (savedId !== getProjectId(incoming)) throw conflict;
	} else {
		// Legacy projects acquire an ID on their first save. Only the active
		// document with the same source may use that migration path.
		if (
			mode !== "existing" ||
			!isTrustedProjectPath(filePath) ||
			normalizeVideoSourcePath(getProjectVideoPath(saved)) !==
				normalizeVideoSourcePath(getProjectVideoPath(incoming))
		) {
			throw conflict;
		}
	}
	return raw;
}

export function registerProjectHandlers() {
	ipcMain.handle("rename-library-project", async (event, source: string, name: string) => {
		try {
			const entries = await listProjectLibraryEntries();
			const target = await renameLibraryProject(
				source,
				name,
				entries.entries.map((entry) => entry.path),
				(value) => [getProjectThumbnailPath(value), getProjectBackupPath(value)],
			);
			if (currentProjectPath && normalizePath(currentProjectPath) === normalizePath(source))
				setCurrentProjectPath(target);
			rememberEditorRename(event.sender, source, target);
			const warning = await persistRecentMetadata(() => rememberRecentProject(target));
			return { success: true, path: target, warning };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});
	const imports = new Map<number, AbortController>();
	const pendingImports = new Map<number, Set<string>>();
	const watchedImportSenders = new WeakSet<Electron.WebContents>();
	const abandonImports = (owner: number) => {
		imports.get(owner)?.abort();
		const outputs = pendingImports.get(owner);
		pendingImports.delete(owner);
		void Promise.allSettled([...(outputs ?? [])].map(discardRecordingImport)).then(
			(results) => {
				for (const result of results)
					if (result.status === "rejected")
						console.warn("Could not discard abandoned import", result.reason);
			},
		);
	};
	ipcMain.handle("finish-recording-import", async (event, keepPath: string, commit = false) => {
		if (imports.has(event.sender.id))
			return { success: false, error: "Import is still running" };
		const outputs = pendingImports.get(event.sender.id);
		// Commit only after the renderer confirms that its project is still active.
		if (commit) outputs?.delete(keepPath);
		try {
			for (const output of outputs ?? []) {
				if (output === keepPath) continue;
				await discardRecordingImport(output);
				outputs?.delete(output);
			}
			if (!outputs?.size) pendingImports.delete(event.sender.id);
			return { success: true };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});
	ipcMain.handle("cancel-recording-import", (event) => {
		imports.get(event.sender.id)?.abort();
		return { success: true };
	});
	ipcMain.handle("get-recording-thumbnail", async (_, file: string) => {
		try {
			return { success: true, value: await getRecordingThumbnail(file) };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});
	ipcMain.handle("checkpoint-library-project", async (_, file: string) => {
		try {
			if (typeof file !== "string") throw new Error("Invalid project");
			const directory = await getProjectsDir();
			const source = path.resolve(file);
			if (
				path.dirname(source) !== path.resolve(directory) ||
				!source.toLowerCase().endsWith(`.${PROJECT_FILE_EXTENSION}`)
			) {
				throw new Error("Only local projects can be checkpointed");
			}
			let contents = "";
			await queueProjectOperation([source], async () => {
				if (!(await fs.lstat(source)).isFile()) throw new Error("Not a regular project");
				const project = parseJsonWithByteOrderMark(await fs.readFile(source, "utf8"));
				if (!isLoadableProjectData(project)) throw new Error("Invalid project");
				contents = JSON.stringify({ ...project, projectId: randomUUID() }, null, 2);
			});
			// Give the copy an independent identity without rebinding autosave or
			// changing the original path. No source media is duplicated.
			const name = path.parse(source).name.slice(0, 80);
			const target = await createUntitledProject(directory, contents, `Checkpoint - ${name}`);
			return { success: true, name: path.parse(target).name };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});
	ipcMain.handle("get-project-preview", async (_, projectPath: string) => {
		try {
			return { success: true, value: await readProjectPreview(projectPath) };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});
	ipcMain.handle("list-recordings", async (_, includeSources?: boolean) => {
		try {
			return { success: true, value: await listRecordings(includeSources === true) };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});
	ipcMain.handle("set-recordings-removed", async (_, paths: string[], removed: boolean) => {
		try {
			await setRecordingsRemoved(paths, removed);
			return { success: true, value: null };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});
	ipcMain.handle(
		"import-recording",
		async (event, currentPath: string, recordingPath: string) => {
			const owner = event.sender.id;
			if (!watchedImportSenders.has(event.sender)) {
				watchedImportSenders.add(event.sender);
				event.sender.once("destroyed", () => abandonImports(owner));
				event.sender.on("render-process-gone", () => abandonImports(owner));
				event.sender.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
					if (isMainFrame && !isInPlace) abandonImports(owner);
				});
			}
			if (imports.has(owner))
				return { success: false, error: "An import is already running" };
			const controller = new AbortController();
			imports.set(owner, controller);
			try {
				const value = await importRecording(currentPath, recordingPath, controller.signal);
				if (controller.signal.aborted || event.sender.isDestroyed()) {
					await discardRecordingImport(value.path);
					throw new Error("Import cancelled because its editor closed or reloaded");
				}
				const outputs = pendingImports.get(owner) ?? new Set<string>();
				outputs.add(value.path);
				pendingImports.set(owner, outputs);
				return { success: true, value };
			} catch (error) {
				return { success: false, error: String(error) };
			} finally {
				imports.delete(owner);
			}
		},
	);
	ipcMain.handle("reveal-in-folder", async (_, filePath: string) => {
		try {
			// shell.showItemInFolder doesn't return a value, it throws on error
			shell.showItemInFolder(filePath);
			return { success: true };
		} catch (error) {
			console.error(`Error revealing item in folder: ${filePath}`, error);
			// Fallback to open the directory if revealing the item fails
			// This might happen if the file was moved or deleted after export,
			// or if the path is somehow invalid for showItemInFolder
			try {
				const openPathResult = await shell.openPath(path.dirname(filePath));
				if (openPathResult) {
					// openPath returned an error message
					return { success: false, error: openPathResult };
				}
				return { success: true, message: "Could not reveal item, but opened directory." };
			} catch (openError) {
				console.error(`Error opening directory: ${path.dirname(filePath)}`, openError);
				return { success: false, error: String(error) };
			}
		}
	});

	ipcMain.handle("open-recordings-folder", async () => {
		try {
			const recordingsDir = await getRecordingsDir();
			const openPathResult = await shell.openPath(recordingsDir);
			if (openPathResult) {
				return {
					success: false,
					error: openPathResult,
					message: "Failed to open recordings folder.",
				};
			}

			return { success: true };
		} catch (error) {
			console.error("Failed to open recordings folder:", error);
			return {
				success: false,
				error: String(error),
				message: "Failed to open recordings folder.",
			};
		}
	});

	ipcMain.handle("get-recordings-directory", async () => {
		const defaultDir = getDefaultRecordingsDir();
		try {
			const recordingsDir = await getRecordingsDir();
			return {
				success: true,
				path: recordingsDir,
				isDefault: recordingsDir === defaultDir,
			};
		} catch (error) {
			return {
				success: false,
				path: defaultDir,
				isDefault: true,
				error: String(error),
			};
		}
	});

	ipcMain.handle("choose-recordings-directory", async () => {
		try {
			const current = await getRecordingsDir();
			const result = await dialog.showOpenDialog({
				title: "Choose recordings folder",
				defaultPath: current,
				properties: ["openDirectory", "createDirectory", "promptToCreate"],
			});

			if (result.canceled || result.filePaths.length === 0) {
				return { success: false, canceled: true, path: current };
			}

			const selectedPath = path.resolve(result.filePaths[0]);
			await fs.mkdir(selectedPath, { recursive: true });
			await fs.access(selectedPath, fsConstants.W_OK);
			await persistRecordingsDirectorySetting(selectedPath);

			return {
				success: true,
				path: selectedPath,
				isDefault: selectedPath === getDefaultRecordingsDir(),
			};
		} catch (error) {
			return {
				success: false,
				error: String(error),
				message: "Failed to set recordings folder",
			};
		}
	});

	ipcMain.handle(
		"save-project-file",
		async (
			event,
			projectData: unknown,
			suggestedName?: string,
			existingProjectPath?: string,
			thumbnailDataUrl?: string | null,
		) => {
			try {
				const projectsDir = await getProjectsDir();
				const preparedProject = ensureProjectDataHasProjectId(projectData);
				const trustedExistingProjectPath =
					existingProjectPath &&
					path.extname(existingProjectPath).toLowerCase() ===
						`.${PROJECT_FILE_EXTENSION}` &&
					(isTrustedProjectPath(existingProjectPath) ||
						editorProjectPath(event.sender) === path.resolve(existingProjectPath) ||
						isPathInsideDirectory(existingProjectPath, projectsDir))
						? path.resolve(existingProjectPath)
						: null;

				if (trustedExistingProjectPath) {
					await writeProjectFileAtomically(
						trustedExistingProjectPath,
						JSON.stringify(preparedProject.projectData, null, 2),
						async () => {
							return verifyProjectForSave(
								event.sender,
								trustedExistingProjectPath,
								projectData,
								"existing",
							);
						},
					);
					setCurrentProjectPath(trustedExistingProjectPath);
					rememberProjectRevision(
						event.sender,
						trustedExistingProjectPath,
						preparedProject.projectData,
					);
					await updateProjectThumbnail(trustedExistingProjectPath, thumbnailDataUrl);
					await persistRecentMetadata(() =>
						rememberRecentProject(trustedExistingProjectPath),
					);
					return {
						success: true,
						path: trustedExistingProjectPath,
						projectId: preparedProject.projectId,
						message: "Project saved successfully",
					};
				}

				if (existingProjectPath) {
					return {
						success: false,
						message:
							"Project path is no longer trusted. Use Save As to choose a project file.",
					};
				}

				const safeName = normalizeProjectSaveName(suggestedName) || `project-${Date.now()}`;
				const defaultName = `${safeName}.${PROJECT_FILE_EXTENSION}`;

				const result = await dialog.showSaveDialog({
					title: "Save Recordly Project",
					defaultPath: path.join(projectsDir, defaultName),
					filters: [
						{ name: "Recordly Project", extensions: [PROJECT_FILE_EXTENSION] },
						{ name: "JSON", extensions: ["json"] },
					],
					properties: ["createDirectory", "showOverwriteConfirmation"],
				});

				const { filePath } = result;
				if (result.canceled || !filePath) {
					return {
						success: false,
						canceled: true,
						message: "Save project canceled",
					};
				}

				await writeProjectFileAtomically(
					filePath,
					JSON.stringify(preparedProject.projectData, null, 2),
				);
				setCurrentProjectPath(filePath);
				rememberProjectRevision(event.sender, filePath, preparedProject.projectData);
				await updateProjectThumbnail(filePath, thumbnailDataUrl);
				await persistRecentMetadata(() => rememberRecentProject(filePath));

				return {
					success: true,
					path: filePath,
					projectId: preparedProject.projectId,
					message: "Project saved successfully",
				};
			} catch (error) {
				if (
					error instanceof ProjectSaveConflictError ||
					error instanceof ProjectBackupConflictError
				) {
					return { success: false, message: error.message };
				}
				console.error("Failed to save project file:", error);
				return {
					success: false,
					message: "Failed to save project file",
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle(
		"save-project-file-named",
		async (
			event,
			projectData: unknown,
			projectName: string,
			thumbnailDataUrl?: string | null,
			mode?: unknown,
		) => {
			try {
				const normalizedProjectName = normalizeProjectSaveName(projectName);
				if (!normalizedProjectName) {
					return {
						success: false,
						message: "Project name is required",
					};
				}

				const projectsDir = await getProjectsDir();
				const namedSaveMode = normalizeNamedProjectSaveMode(mode);
				const activeProjectPath =
					editorProjectPath(event.sender) ??
					(isTrustedProjectPath(currentProjectPath) ? currentProjectPath : null);
				const targetProjectPath = path.join(
					projectsDir,
					`${normalizedProjectName}.${PROJECT_FILE_EXTENSION}`,
				);
				const [activeResolvedPath, targetResolvedPath] = await Promise.all([
					activeProjectPath
						? resolveComparablePath(activeProjectPath)
						: Promise.resolve(null),
					resolveComparablePath(targetProjectPath),
				]);
				const isSavingToDifferentPath =
					!activeResolvedPath || activeResolvedPath !== targetResolvedPath;
				const preparedProject =
					namedSaveMode === "copy" && isSavingToDifferentPath
						? (() => {
								const projectId = randomUUID();
								return {
									projectId,
									projectData: withProjectId(projectData, projectId),
								};
							})()
						: ensureProjectDataHasProjectId(projectData);

				const renamedFrom =
					namedSaveMode === "rename" && isSavingToDifferentPath
						? activeProjectPath
						: null;
				let priorContents: string | undefined;
				await writeProjectFileAtomically(
					targetProjectPath,
					JSON.stringify(preparedProject.projectData, null, 2),
					async () => {
						if (renamedFrom) {
							priorContents = await verifyProjectForSave(
								event.sender,
								renamedFrom,
								projectData,
								"existing",
							);
						}
						return verifyProjectForSave(
							event.sender,
							targetProjectPath,
							isSavingToDifferentPath ? preparedProject.projectData : projectData,
							isSavingToDifferentPath ? "named" : "existing",
						);
					},
					renamedFrom
						? {
								source: renamedFrom,
								finish: async () => {
									await preserveRenamedProjectBackup(
										renamedFrom,
										targetProjectPath,
									);
									// Never remove a source that changed while the destination was being saved.
									if (
										(await fs.readFile(renamedFrom, "utf8")) !== priorContents
									) {
										throw new ProjectSaveConflictError(
											"The original project changed during rename. Both files were kept.",
										);
									}
									await fs
										.unlink(renamedFrom)
										.catch((unlinkError: NodeJS.ErrnoException) => {
											if (unlinkError.code !== "ENOENT") {
												throw unlinkError;
											}
										});
									await fs
										.rm(getProjectThumbnailPath(renamedFrom), { force: true })
										.catch(() => undefined);
									await fs
										.rm(getProjectBackupPath(renamedFrom), { force: true })
										.catch(() => undefined);
									await transferProjectHistory(renamedFrom, targetProjectPath);
								},
							}
						: undefined,
				);

				setCurrentProjectPath(targetProjectPath);
				rememberProjectRevision(
					event.sender,
					targetProjectPath,
					preparedProject.projectData,
				);
				await updateProjectThumbnail(targetProjectPath, thumbnailDataUrl);
				await persistRecentMetadata(async () => {
					if (!renamedFrom) {
						await rememberRecentProject(targetProjectPath);
						return;
					}
					const recentProjectPaths = await loadRecentProjectPaths();
					const filteredRecentProjectPaths: string[] = [];
					for (const recentProjectPath of recentProjectPaths) {
						const recentResolvedPath = await resolveComparablePath(recentProjectPath);
						if (recentResolvedPath !== activeResolvedPath) {
							filteredRecentProjectPaths.push(recentProjectPath);
						}
					}
					await saveRecentProjectPaths([
						targetProjectPath,
						...filteredRecentProjectPaths,
					]);
				});

				return {
					success: true,
					path: targetProjectPath,
					projectId: preparedProject.projectId,
					message: "Project saved successfully",
				};
			} catch (error) {
				if (
					error instanceof ProjectSaveConflictError ||
					error instanceof ProjectBackupConflictError
				) {
					return { success: false, message: error.message };
				}
				console.error("Failed to save named project file:", error);
				return {
					success: false,
					message: "Failed to save project file",
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle("load-project-file", async (event) => {
		try {
			const projectsDir = await getProjectsDir();
			const result = await dialog.showOpenDialog({
				title: "Open Recordly Project",
				defaultPath: projectsDir,
				filters: [
					{
						name: "Recordly Project",
						extensions: [PROJECT_FILE_EXTENSION, ...LEGACY_PROJECT_FILE_EXTENSIONS],
					},
					{ name: "JSON", extensions: ["json"] },
					{ name: "Recordly Project Backup", extensions: ["bak"] },
					{ name: "All Files", extensions: ["*"] },
				],
				properties: ["openFile"],
			});

			if (result.canceled || result.filePaths.length === 0) {
				return { success: false, canceled: true, message: "Open project canceled" };
			}

			rememberProjectPickedForRelink(event.sender, result.filePaths[0]);
			return await openProjectWithRecoveryDialog(event, result.filePaths[0], true);
		} catch (error) {
			console.error("Failed to load project file:", error);
			return {
				success: false,
				message: "Failed to load project file",
				error: String(error),
			};
		}
	});

	ipcMain.handle("load-current-project-file", async (event) => {
		try {
			if (!currentProjectPath) {
				return { success: false, message: "No active project" };
			}

			return await openProjectWithRecoveryDialog(event, currentProjectPath);
		} catch (error) {
			console.error("Failed to load current project file:", error);
			return {
				success: false,
				message: "Failed to load current project file",
				error: String(error),
			};
		}
	});

	ipcMain.handle("get-projects-directory", async () => {
		try {
			return {
				success: true,
				path: await getProjectsDir(),
			};
		} catch (error) {
			return {
				success: false,
				error: String(error),
			};
		}
	});

	ipcMain.handle(
		"create-project-file",
		async (event, projectData: unknown, thumbnailDataUrl?: string | null) => {
			try {
				const prepared = ensureProjectDataHasProjectId(projectData);
				const target = await createUntitledProject(
					await getProjectsDir(),
					JSON.stringify(prepared.projectData, null, 2),
				);
				setCurrentProjectPath(target);
				rememberProjectRevision(event.sender, target, prepared.projectData);
				const warning = await persistRecentMetadata(() => rememberRecentProject(target));
				await updateProjectThumbnail(target, thumbnailDataUrl);
				return { success: true, path: target, projectId: prepared.projectId, warning };
			} catch (error) {
				return { success: false, message: String(error) };
			}
		},
	);
	ipcMain.handle("trash-project-files", async (_, paths: unknown) => {
		try {
			const result = await trashLibraryProjects(paths, {
				list: listProjectLibraryEntries,
				trash: (filePath) => shell.trashItem(filePath),
				thumbnailPath: getProjectThumbnailPath,
			});
			if (currentProjectPath && result.deleted.includes(path.resolve(currentProjectPath)))
				setCurrentProjectPath(null);
			const warning = await persistRecentMetadata(async () =>
				saveRecentProjectPaths(
					(await loadRecentProjectPaths()).filter(
						(p) => !result.deleted.includes(path.resolve(p)),
					),
				),
			);
			return { success: result.errors.length === 0, ...result, warning };
		} catch (error) {
			return { success: false, deleted: [], errors: [String(error)] };
		}
	});

	ipcMain.handle("list-project-files", async () => {
		try {
			const library = await listProjectLibraryEntries();
			return {
				success: true,
				projectsDir: library.projectsDir,
				entries: library.entries,
			};
		} catch (error) {
			return {
				success: false,
				projectsDir: null,
				entries: [],
				error: String(error),
			};
		}
	});

	ipcMain.handle("open-project-file-at-path", async (event, filePath: string) => {
		try {
			return await openProjectWithRecoveryDialog(event, filePath);
		} catch (error) {
			console.error("Failed to open project file at path:", error);
			return {
				success: false,
				message: "Failed to open project file",
				error: String(error),
			};
		}
	});

	ipcMain.handle(
		"relink-project-recording",
		async (event, projectPath: string, labels: RecordingRelinkLabels) => {
			try {
				return await promptToRelinkProjectRecording(event.sender, projectPath, labels);
			} catch (error) {
				console.error("Failed to relink project recording:", error);
				return {
					success: false,
					message: error instanceof Error ? error.message : String(error),
				};
			}
		},
	);

	ipcMain.handle("open-projects-directory", async () => {
		try {
			const projectsDir = await getProjectsDir();
			const openPathResult = await shell.openPath(projectsDir);
			if (openPathResult) {
				return {
					success: false,
					error: openPathResult,
					message: "Failed to open projects folder.",
				};
			}

			return { success: true, path: projectsDir };
		} catch (error) {
			console.error("Failed to open projects folder:", error);
			return {
				success: false,
				error: String(error),
				message: "Failed to open projects folder.",
			};
		}
	});
	ipcMain.handle(
		"set-current-video-path",
		async (
			event,
			path: string,
			options?: { preserveProjectPath?: boolean; hideOverlayCursorByDefault?: boolean },
		) => {
			setCurrentVideoPath(normalizeVideoSourcePath(path) ?? path);
			approveUserPath(currentVideoPath);
			const resolvedSession = (await resolveRecordingSession(currentVideoPath)) ?? {
				videoPath: currentVideoPath!,
			};

			const nextSession = {
				...resolvedSession,
				hideOverlayCursorByDefault:
					normalizeBoolean(options?.hideOverlayCursorByDefault) ||
					normalizeBoolean(resolvedSession.hideOverlayCursorByDefault),
			};

			setCurrentRecordingSession(nextSession);
			await replaceApprovedSessionLocalReadPaths([resolvedSession.videoPath]);

			if (!options?.preserveProjectPath) {
				forgetEditorProject(event.sender);
				setCurrentProjectPath(null);
			}

			for (const window of BrowserWindow.getAllWindows()) {
				if (!window.isDestroyed()) {
					window.webContents.send("recording-session-changed", nextSession);
				}
			}

			return { success: true };
		},
	);

	ipcMain.handle(
		"set-current-recording-session",
		async (
			event,
			session: {
				videoPath: string;
				hideOverlayCursorByDefault?: boolean;
			},
			options?: { preserveProjectPath?: boolean },
		) => {
			const normalizedVideoPath =
				normalizeVideoSourcePath(session.videoPath) ?? session.videoPath;
			setCurrentVideoPath(normalizedVideoPath);
			setCurrentRecordingSession({
				videoPath: normalizedVideoPath,
				hideOverlayCursorByDefault: normalizeBoolean(session.hideOverlayCursorByDefault),
			});
			await rememberApprovedLocalReadPath(currentRecordingSession!.videoPath);
			if (!options?.preserveProjectPath) {
				forgetEditorProject(event.sender);
				setCurrentProjectPath(null);
			}
			await persistRecordingSessionManifest(currentRecordingSession!);

			for (const window of BrowserWindow.getAllWindows()) {
				if (!window.isDestroyed()) {
					window.webContents.send("recording-session-changed", currentRecordingSession);
				}
			}

			return { success: true };
		},
	);

	ipcMain.handle("get-current-recording-session", () => {
		if (!currentRecordingSession) {
			return { success: false };
		}

		return {
			success: true,
			session: currentRecordingSession,
		};
	});

	ipcMain.handle("get-current-video-path", () => {
		return currentVideoPath ? { success: true, path: currentVideoPath } : { success: false };
	});

	ipcMain.handle("clear-current-video-path", () => {
		setCurrentVideoPath(null);
		setCurrentRecordingSession(null);
		return { success: true };
	});

	ipcMain.handle("delete-recording-file", async (_, filePath: string) => {
		try {
			if (!filePath) {
				return { success: false, error: "Only auto-generated recordings can be deleted" };
			}
			const resolvedPath = await fs.realpath(filePath).catch(() => path.resolve(filePath));
			const recordingsDirRaw = await getRecordingsDir();
			const recordingsDir = await fs
				.realpath(recordingsDirRaw)
				.catch(() => path.resolve(recordingsDirRaw));
			if (
				!isPathInsideDirectory(resolvedPath, recordingsDir) ||
				!isAutoRecordingPath(resolvedPath)
			) {
				return { success: false, error: "Only auto-generated recordings can be deleted" };
			}
			await fs.unlink(resolvedPath);
			// Also delete the cursor telemetry sidecar if it exists
			const telemetryPath = getTelemetryPathForVideo(resolvedPath);
			await fs.unlink(telemetryPath).catch(() => undefined);
			const currentResolved = currentVideoPath
				? await fs.realpath(currentVideoPath).catch(() => currentVideoPath)
				: null;
			if (currentResolved === resolvedPath) {
				setCurrentVideoPath(null);
				setCurrentRecordingSession(null);
			}
			return { success: true };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});

	ipcMain.handle("get-local-media-url", async (_, filePath: string) => {
		const baseUrl = getMediaServerBaseUrl();
		if (!baseUrl || !filePath) {
			return { success: false as const };
		}
		const resolved = await resolveApprovedLocalMediaPath(filePath);
		if (!resolved) {
			const normalized = path.resolve(filePath);
			console.warn(`[get-local-media-url] Blocked disallowed path: ${normalized}`);
			return { success: false as const };
		}
		return { success: true as const, url: buildMediaUrl(baseUrl, resolved) };
	});
}
