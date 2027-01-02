import { randomUUID } from "node:crypto";
import { existsSync, constants as fsConstants, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import type { ProjectPreviewData } from "../../../src/types/projectPreview";
import { getDefaultRecordingsDir, RECORDINGS_DIR, USER_DATA_PATH } from "../../appPaths";
import { buildMediaUrl, getMediaServerBaseUrl } from "../../mediaServer";
import { getMediaContentType, isSupportedLocalMediaPath } from "../../mediaTypes";
import {
	LEGACY_PROJECT_FILE_EXTENSIONS,
	MAX_RECENT_PROJECTS,
	PROJECT_FILE_EXTENSION,
	PROJECT_THUMBNAIL_SUFFIX,
	PROJECTS_DIRECTORY_NAME,
	RECENT_PROJECTS_FILE,
	RECORDINGS_SETTINGS_FILE,
} from "../constants";
import { getFfmpegBinaryPath } from "../ffmpeg/binary";
import { probeNativeVideoMetadata } from "../ffmpeg/metadata";
import {
	approvedLocalReadPaths,
	currentProjectPath,
	setCurrentProjectPath,
	setCurrentRecordingSession,
	setCurrentVideoPath,
	setCustomRecordingsDir,
	setRecordingsDirLoaded,
} from "../state";
import type { ProjectLibraryEntry } from "../types";
import {
	getRecordingsDir,
	normalizePath,
	normalizeVideoSourcePath,
	parseJsonWithByteOrderMark,
} from "../utils";
import { getProjectBackupPath, writeProjectFileAtomically } from "./atomicSave";
import { createUntitledProject } from "./createUntitledProject";
import { readProjectHistory } from "./projectHistory";
import { persistRecentMetadata } from "./recentMetadata";
import { hasFreshProjectThumbnail } from "./thumbnailFreshness";

export { normalizePath, normalizeVideoSourcePath };

export function getAssetRootPath() {
	if (app.isPackaged) {
		return path.join(process.resourcesPath, "assets");
	}

	return path.join(app.getAppPath(), "public");
}

export function isPathInsideDirectory(candidatePath: string, directoryPath: string) {
	const normalizedCandidatePath = normalizePath(candidatePath);
	const normalizedDirectoryPath = normalizePath(directoryPath);
	return (
		normalizedCandidatePath === normalizedDirectoryPath ||
		normalizedCandidatePath.startsWith(`${normalizedDirectoryPath}${path.sep}`)
	);
}

export function isAllowedLocalReadPath(candidatePath: string) {
	const tempRoot = app.getPath("temp");
	const allowedPrefixes = [
		RECORDINGS_DIR,
		getDefaultRecordingsDir(),
		USER_DATA_PATH,
		getAssetRootPath(),
		tempRoot,
	];
	const normalizedCandidatePath = normalizePath(candidatePath);

	// Canonicalize so a path is judged by where it really lives. A symlink under
	// an allowed prefix that points outside is still rejected, while a path that
	// only *looks* foreign — a Windows 8.3 short name such as
	// `C:\Users\RUNNER~1\AppData\Local\Temp\...`, or a junction into an allowed
	// root — resolves inside the allowed root and is accepted. Requiring the
	// lexical form to match as well rejected those outright.
	let canonicalCandidatePath: string | null = null;
	try {
		canonicalCandidatePath = normalizePath(realpathSync(normalizedCandidatePath));
	} catch {
		// File may not exist yet; the lexical path decides.
	}

	// Security: only allow paths under app-managed directories or paths the user
	// has explicitly opted into (recording session sources, files chosen via
	// dialog, app-produced exports).
	const isAllowed = (candidate: string) =>
		allowedPrefixes.some((prefix) => isPathInsideDirectory(candidate, prefix)) ||
		approvedLocalReadPaths.has(candidate);

	if (!canonicalCandidatePath) {
		return isAllowed(normalizedCandidatePath);
	}
	if (isAllowed(canonicalCandidatePath)) {
		return true;
	}

	// macOS exposes the system temp directory under /var, resolved to /private/var.
	// Resolve only the OS-provided root, never a link inside it.
	try {
		return isPathInsideDirectory(canonicalCandidatePath, realpathSync(tempRoot));
	} catch {
		return false;
	}
}

// Keep loopback media-server access restricted to allowlisted or explicitly
// approved files. Direct renderer-side read-local-file calls can be more
// permissive, but URL-based serving must stay scoped so arbitrary paths do not
// become fetchable inside the app.
export async function isAllowedLocalMediaPath(candidatePath: string) {
	const normalizedCandidatePath = normalizePath(candidatePath);
	return isAllowedLocalReadPath(normalizedCandidatePath);
}

async function collectApprovedLocalReadPaths(filePath?: string | null): Promise<string[]> {
	const normalizedPath = normalizeVideoSourcePath(filePath);
	if (!normalizedPath) {
		return [];
	}

	const approvedPaths = [normalizePath(normalizedPath)];

	try {
		const realPath = await fs.realpath(approvedPaths[0]);
		const normalizedRealPath = normalizePath(realPath);
		if (!approvedPaths.includes(normalizedRealPath)) {
			approvedPaths.push(normalizedRealPath);
		}
	} catch {
		// Ignore missing files; the eventual read will surface the real error.
	}

	return approvedPaths;
}

export async function rememberApprovedLocalReadPath(filePath?: string | null) {
	const normalizedPath = normalizeVideoSourcePath(filePath);
	if (!normalizedPath) {
		return;
	}

	const approvedPaths = await collectApprovedLocalReadPaths(normalizedPath);
	for (const approvedPath of approvedPaths) {
		approvedLocalReadPaths.add(approvedPath);
	}
}

export async function resolveApprovedLocalMediaPath(candidatePath: string): Promise<string | null> {
	const normalizedCandidatePath = normalizePath(candidatePath);
	const realPath = await fs.realpath(normalizedCandidatePath).catch(() => null);

	if (!realPath) {
		return null;
	}

	const stat = await fs.stat(realPath).catch(() => null);
	if (!stat?.isFile() || !isSupportedLocalMediaPath(realPath)) {
		return null;
	}

	if (!(await isAllowedLocalMediaPath(realPath))) {
		return null;
	}

	await rememberApprovedLocalReadPath(candidatePath);
	return realPath;
}

export async function replaceApprovedSessionLocalReadPaths(
	filePaths: Array<string | null | undefined>,
) {
	const nextApprovedPaths = new Set<string>();
	const approvedPathLists = await Promise.all(
		filePaths.map((filePath) => collectApprovedLocalReadPaths(filePath)),
	);

	for (const approvedPathList of approvedPathLists) {
		for (const approvedPath of approvedPathList) {
			nextApprovedPaths.add(approvedPath);
		}
	}

	approvedLocalReadPaths.clear();
	for (const approvedPath of nextApprovedPaths) {
		approvedLocalReadPaths.add(approvedPath);
	}
}

export async function resolveProjectMediaSources(project: unknown): Promise<
	| { success: true; videoPath: string }
	| {
			success: false;
			message: string;
			code?: "invalid-project" | "missing-video-path" | "media-missing";
	  }
> {
	if (!project || typeof project !== "object") {
		return { success: false, code: "invalid-project", message: "Invalid project file format" };
	}

	const rawVideoPath = (project as { videoPath?: unknown }).videoPath;
	if (typeof rawVideoPath !== "string") {
		return {
			success: false,
			code: "missing-video-path",
			message: "Project file is missing a video path",
		};
	}

	const normalizedVideoPath = normalizeVideoSourcePath(rawVideoPath);
	if (!normalizedVideoPath) {
		return {
			success: false,
			code: "missing-video-path",
			message: "Project file is missing a valid video path",
		};
	}

	const recording = await fs.stat(normalizedVideoPath).catch(() => null);
	if (!recording?.isFile()) {
		return {
			success: false,
			// The renderer turns this into an explanation instead of showing the raw
			// path: the recording a project points at can be moved or deleted after
			// the project was saved.
			code: "media-missing" as const,
			message: `Project video file not found: ${normalizedVideoPath}`,
		};
	}

	return {
		success: true,
		videoPath: normalizedVideoPath,
	};
}

export async function getProjectsDir() {
	const projectsDir = path.join(await getRecordingsDir(), PROJECTS_DIRECTORY_NAME);
	await fs.mkdir(projectsDir, { recursive: true });
	return projectsDir;
}

export async function persistRecordingsDirectorySetting(nextDir: string) {
	setCustomRecordingsDir(path.resolve(nextDir));
	setRecordingsDirLoaded(true);
	await fs.writeFile(
		RECORDINGS_SETTINGS_FILE,
		JSON.stringify({ recordingsDir: path.resolve(nextDir) }, null, 2),
		"utf-8",
	);
}

export function hasProjectFileExtension(filePath: string) {
	const extension = path.extname(filePath).replace(/^\./, "").toLowerCase();
	return [PROJECT_FILE_EXTENSION, ...LEGACY_PROJECT_FILE_EXTENSIONS].includes(extension);
}

export function getProjectThumbnailPath(projectPath: string) {
	return `${projectPath}${PROJECT_THUMBNAIL_SUFFIX}`;
}

export async function saveProjectThumbnail(projectPath: string, thumbnailDataUrl?: string | null) {
	const thumbnailPath = getProjectThumbnailPath(projectPath);
	if (thumbnailDataUrl === undefined) {
		return existsSync(thumbnailPath) ? thumbnailPath : null;
	}

	if (!thumbnailDataUrl) {
		await fs.rm(thumbnailPath, { force: true }).catch(() => undefined);
		return null;
	}

	const match = thumbnailDataUrl.match(/^data:image\/png;base64,(.+)$/);
	if (!match) {
		throw new Error("Project thumbnail must be a PNG data URL.");
	}

	await fs.writeFile(thumbnailPath, Buffer.from(match[1], "base64"));
	return thumbnailPath;
}

export async function loadRecentProjectPaths() {
	try {
		const content = await fs.readFile(RECENT_PROJECTS_FILE, "utf-8");
		const parsed = parseJsonWithByteOrderMark<{ paths?: unknown }>(content);
		return Array.isArray(parsed.paths)
			? parsed.paths.filter(
					(value): value is string =>
						typeof value === "string" && value.trim().length > 0,
				)
			: [];
	} catch {
		return [];
	}
}

export async function saveRecentProjectPaths(paths: string[]) {
	const normalizedPaths = Array.from(new Set(paths.map((value) => normalizePath(value)))).slice(
		0,
		MAX_RECENT_PROJECTS,
	);
	await fs.writeFile(
		RECENT_PROJECTS_FILE,
		JSON.stringify({ paths: normalizedPaths }, null, 2),
		"utf-8",
	);
}

export async function rememberRecentProject(projectPath: string) {
	if (!hasProjectFileExtension(projectPath)) {
		return;
	}

	const existingPaths = await loadRecentProjectPaths();
	await saveRecentProjectPaths([projectPath, ...existingPaths]);
}

export async function buildProjectLibraryEntry(
	projectPath: string,
	projectsDir: string,
): Promise<ProjectLibraryEntry | null> {
	try {
		const normalizedPath = normalizePath(projectPath);
		if (!hasProjectFileExtension(normalizedPath)) {
			return null;
		}

		const stats = await fs.stat(normalizedPath);
		if (!stats.isFile()) {
			return null;
		}

		const thumbnailPath = getProjectThumbnailPath(normalizedPath);
		const thumbnailExists = await hasFreshProjectThumbnail(thumbnailPath, stats.mtimeMs);

		return {
			path: normalizedPath,
			name: path
				.basename(normalizedPath)
				.replace(
					new RegExp(
						`\\.(${[PROJECT_FILE_EXTENSION, ...LEGACY_PROJECT_FILE_EXTENSIONS].join("|")})$`,
						"i",
					),
					"",
				),
			updatedAt: stats.mtimeMs,
			createdAt: stats.birthtimeMs || stats.ctimeMs,
			thumbnailPath: thumbnailExists ? thumbnailPath : null,
			isCurrent: Boolean(
				currentProjectPath && normalizePath(currentProjectPath) === normalizedPath,
			),
			isInProjectsDirectory: path.dirname(normalizedPath) === normalizePath(projectsDir),
		};
	} catch {
		return null;
	}
}

async function getProjectLibraryCandidates() {
	const projectsDir = await getProjectsDir();
	const projectPaths: string[] = [];

	try {
		const entries = await fs.readdir(projectsDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile()) {
				continue;
			}

			const entryPath = path.join(projectsDir, entry.name);
			if (hasProjectFileExtension(entryPath)) {
				projectPaths.push(entryPath);
			}
		}
	} catch {
		// Ignore directory read failures and fall back to recent files.
	}

	const recentProjectPaths = await loadRecentProjectPaths();
	const candidatePaths = Array.from(new Set([...projectPaths, ...recentProjectPaths]));
	return { projectsDir, candidatePaths };
}

export async function listProjectLibraryEntries() {
	const { projectsDir, candidatePaths } = await getProjectLibraryCandidates();
	const entries = (
		await Promise.all(
			candidatePaths.map((candidatePath) =>
				buildProjectLibraryEntry(candidatePath, projectsDir),
			),
		)
	)
		.filter((entry): entry is ProjectLibraryEntry => entry != null)
		.sort((left, right) => right.updatedAt - left.updatedAt);

	await persistRecentMetadata(() => saveRecentProjectPaths(entries.map((entry) => entry.path)));

	return {
		projectsDir,
		entries,
	};
}

export function isLoadableProjectData(
	projectData: unknown,
): projectData is Record<string, unknown> {
	if (!projectData || typeof projectData !== "object" || Array.isArray(projectData)) {
		return false;
	}

	const candidate = projectData as {
		version?: unknown;
		projectId?: unknown;
		videoPath?: unknown;
		editor?: unknown;
	};

	return (
		typeof candidate.version === "number" &&
		(candidate.projectId === undefined || typeof candidate.projectId === "string") &&
		typeof candidate.videoPath === "string" &&
		candidate.videoPath.trim().length > 0 &&
		candidate.editor != null &&
		typeof candidate.editor === "object" &&
		!Array.isArray(candidate.editor)
	);
}

/** Offer recovery only for an unreadable primary or a backup selected in the open dialog. */
export async function openProjectWithBackupRecovery(
	filePath: string,
	confirmRecovery: (
		projectName: string,
		selectedBackup: boolean,
		modified: Date,
	) => Promise<boolean>,
	allowExplicitBackup = false,
) {
	const selectedBackup = allowExplicitBackup && /\.bak$/i.test(filePath);
	const sourcePath = selectedBackup ? filePath.slice(0, -4) : filePath;
	const canRecover =
		hasProjectFileExtension(sourcePath) || path.extname(sourcePath).toLowerCase() === ".json";
	const original = selectedBackup
		? {
				success: false,
				canceled: false,
				code: "project-invalid",
				message: "Invalid project backup",
			}
		: await loadProjectFromPath(filePath);
	if (original.success || original.code !== "project-invalid" || !canRecover) return original;

	let backup: unknown;
	let modified: Date | undefined;
	try {
		const backupPath = selectedBackup ? filePath : getProjectBackupPath(sourcePath);
		const info = await fs.lstat(backupPath);
		if (!info.isFile()) throw new Error("Invalid project backup");
		modified = info.mtime;
		backup = parseJsonWithByteOrderMark(await fs.readFile(backupPath, "utf-8"));
	} catch {
		if (selectedBackup) return original;
	}
	if (!selectedBackup && !isLoadableProjectData(backup)) {
		for await (const snapshot of readProjectHistory(sourcePath)) {
			try {
				backup = parseJsonWithByteOrderMark(snapshot.contents);
				if (isLoadableProjectData(backup)) {
					modified = snapshot.modified;
					break;
				}
			} catch {
				// Check earlier generations without modifying the damaged files.
			}
		}
	}
	if (!modified || !isLoadableProjectData(backup)) return original;
	const mediaSources = await resolveProjectMediaSources(backup);
	if (!mediaSources.success && mediaSources.code !== "media-missing") return original;

	if (!(await confirmRecovery(path.basename(sourcePath), selectedBackup, modified))) {
		return { success: false, canceled: true };
	}
	const recoveredPath = await createUntitledProject(
		await getProjectsDir(),
		JSON.stringify({ ...backup, projectId: randomUUID() }, null, 2),
		"Recovered Project",
	);
	return loadProjectFromPath(recoveredPath);
}

/** Read a listed project's preview without changing the active project or recording session. */
export async function readProjectPreview(projectPath: string): Promise<ProjectPreviewData> {
	if (typeof projectPath !== "string") throw new Error("Invalid project path");
	const normalizedPath = normalizePath(projectPath);
	// Hover previews must use the same membership rules as the full list, but
	// shouldn't inspect unrelated thumbnails or rewrite recent-project history.
	const { projectsDir, candidatePaths } = await getProjectLibraryCandidates();
	const candidate = candidatePaths.find((value) => normalizePath(value) === normalizedPath);
	if (!candidate || !(await buildProjectLibraryEntry(candidate, projectsDir)))
		throw new Error("Project is not in the library");
	const project = parseJsonWithByteOrderMark(await fs.readFile(normalizedPath, "utf-8"));
	if (!isLoadableProjectData(project)) throw new Error("Invalid project file format");
	const media = await resolveProjectMediaSources(project);
	if (!media.success) throw new Error(media.message);
	const baseUrl = getMediaServerBaseUrl();
	if (!baseUrl) throw new Error("Media server is not ready");
	await rememberApprovedLocalReadPath(media.videoPath);
	return {
		project: project as unknown as ProjectPreviewData["project"],
		videoUrl: buildMediaUrl(baseUrl, media.videoPath),
	};
}

export async function loadProjectFromPath(projectPath: string) {
	const normalizedPath = normalizePath(projectPath);
	let project: unknown;
	try {
		const content = await fs.readFile(normalizedPath, "utf-8");
		project = parseJsonWithByteOrderMark(content);
	} catch (error) {
		return {
			success: false,
			canceled: false,
			code:
				error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT"
					? "project-invalid"
					: undefined,
			message: `Failed to read project file: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (!isLoadableProjectData(project)) {
		return {
			success: false,
			canceled: false,
			code: "project-invalid",
			message: "Invalid project file format",
		};
	}
	const mediaSources = await resolveProjectMediaSources(project);

	if (!mediaSources.success) {
		return {
			success: false,
			canceled: false,
			path: normalizedPath,
			code: mediaSources.code,
			message: mediaSources.message,
		};
	}
	const projectObj = project as Record<string, unknown>;
	const editorObj = projectObj?.editor as Record<string, unknown> | undefined;
	const audioTracks = editorObj?.audioTracks as { sourcePath?: unknown }[] | undefined;
	const audioRegions = editorObj?.audioRegions as
		| { audioPath?: unknown; originalAudioPath?: unknown }[]
		| undefined;
	const approvedProjectPaths: Array<string | null | undefined> = [mediaSources.videoPath];
	if (Array.isArray(audioTracks)) {
		for (const track of audioTracks) {
			if (typeof track?.sourcePath === "string") {
				approvedProjectPaths.push(track.sourcePath);
			}
		}
	}
	if (Array.isArray(audioRegions)) {
		for (const region of audioRegions) {
			if (typeof region?.originalAudioPath === "string") {
				approvedProjectPaths.push(region.originalAudioPath);
			}
			if (typeof region?.audioPath === "string") {
				approvedProjectPaths.push(region.audioPath);
			}
		}
	}
	await replaceApprovedSessionLocalReadPaths(approvedProjectPaths);
	await persistRecentMetadata(() => rememberRecentProject(normalizedPath));

	setCurrentProjectPath(normalizedPath);
	setCurrentVideoPath(mediaSources.videoPath);
	setCurrentRecordingSession({
		videoPath: mediaSources.videoPath,
	});

	return {
		success: true,
		path: normalizedPath,
		project,
	};
}

export async function readMissingProjectRecording(projectPath: string) {
	const project = parseJsonWithByteOrderMark(await fs.readFile(projectPath, "utf-8"));
	if (!isLoadableProjectData(project)) throw new Error("Invalid project file format");
	const media = await resolveProjectMediaSources(project);
	if (media.success || media.code !== "media-missing") {
		throw new Error("This project does not have a missing recording");
	}
	return project as Record<string, unknown> & { videoPath: string };
}

export async function relinkProjectRecording(
	projectPath: string,
	expectedVideoPath: string,
	replacementPath: string,
) {
	const replacement = await fs.realpath(replacementPath);
	if (
		!getMediaContentType(replacement).startsWith("video/") ||
		!(await fs.stat(replacement)).isFile()
	) {
		throw new Error("Select an existing video file");
	}
	await fs.access(replacement, fsConstants.R_OK);
	await probeNativeVideoMetadata(getFfmpegBinaryPath(), replacement);

	const realProjectPath = await fs.realpath(projectPath);
	const project = await readMissingProjectRecording(realProjectPath);
	if (project.videoPath !== expectedVideoPath) {
		throw new Error("The recording path changed while the file picker was open");
	}
	await writeProjectFileAtomically(
		realProjectPath,
		JSON.stringify({ ...project, videoPath: replacement }, null, 2),
		async () => {
			const raw = await fs.readFile(realProjectPath, "utf8");
			const currentProject = parseJsonWithByteOrderMark(raw);
			if (JSON.stringify(currentProject) !== JSON.stringify(project)) {
				throw new Error("The project changed while the recording was being verified");
			}
			await readMissingProjectRecording(realProjectPath);
			return raw;
		},
	);
	return loadProjectFromPath(projectPath);
}

export function isTrustedProjectPath(filePath?: string | null): boolean {
	if (!filePath || !currentProjectPath) return false;
	return normalizePath(filePath) === normalizePath(currentProjectPath);
}
