import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { checkpointProject, historyDirectory } from "./projectHistory";

const pendingWrites = new Map<string, Promise<void>>();

const unsupportedDirectorySyncErrors = new Set([
	"EACCES",
	"EINVAL",
	"EISDIR",
	"ENOSYS",
	"ENOTSUP",
	"EOPNOTSUPP",
	"EPERM",
]);

export function getProjectBackupPath(projectPath: string): string {
	return `${projectPath}.bak`;
}

export class ProjectBackupConflictError extends Error {
	constructor() {
		super("A project backup uses this name. Choose another name or restore the backup.");
	}
}

/** A missing primary may still have a recoverable backup occupying its name. */
export async function hasProjectBackup(projectPath: string): Promise<boolean> {
	try {
		await fs.lstat(getProjectBackupPath(projectPath));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

// Even unrecognised or inaccessible history must reserve its original name.
// Otherwise an unrelated replacement could later recover the wrong content.
export async function hasProjectRecovery(projectPath: string): Promise<boolean> {
	if (await hasProjectBackup(projectPath)) return true;
	try {
		await fs.lstat(historyDirectory(projectPath));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function getQueueKey(projectPath: string): string {
	const resolvedPath = path.resolve(projectPath);
	return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

function createTemporaryPath(parentDir: string, label: string): string {
	return path.join(parentDir, `.recordly-${label}-${process.pid}-${randomUUID()}.tmp`);
}

async function existingFile(filePath: string) {
	try {
		const stat = await fs.lstat(filePath, { bigint: true });
		if (!stat.isFile()) throw new Error("Project must be a regular file");
		return stat;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

async function writeSyncedTemporaryFile(
	filePath: string,
	contents: string,
	mode?: number,
): Promise<void> {
	const handle = await fs.open(filePath, "wx", mode);
	try {
		await handle.writeFile(contents, "utf-8");
		if (mode !== undefined) {
			await handle.chmod(mode);
		}
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function syncExistingFile(filePath: string): Promise<void> {
	const handle = await fs.open(filePath, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** Retain the recovery generation before an editor rename removes its source. */
export async function preserveRenamedProjectBackup(source: string, target: string): Promise<void> {
	// A pre-existing target has already had its previous generation rotated on save.
	if (await hasProjectBackup(target)) return;
	const backup = getProjectBackupPath(target);
	const previous = (await hasProjectBackup(source)) ? getProjectBackupPath(source) : source;
	await fs.copyFile(previous, backup, fsConstants.COPYFILE_EXCL);
	await syncExistingFile(backup);
	await syncParentDirectory(path.dirname(target));
}

async function syncParentDirectory(parentDir: string): Promise<void> {
	if (process.platform === "win32") {
		return;
	}

	try {
		const handle = await fs.open(parentDir, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (!code || !unsupportedDirectorySyncErrors.has(code)) {
			throw error;
		}
	}
}

async function preservePreviousGeneration(
	targetPath: string,
	backupPath: string,
	backupTemporaryPath: string,
	previous: string | void,
	checkUnchanged: () => Promise<void>,
): Promise<void> {
	try {
		await fs.copyFile(targetPath, backupTemporaryPath, fsConstants.COPYFILE_EXCL);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			if (await hasProjectRecovery(targetPath)) throw new ProjectBackupConflictError();
			return;
		}
		throw error;
	}

	await syncExistingFile(backupTemporaryPath);
	if (
		typeof previous === "string" &&
		!(await fs.readFile(backupTemporaryPath)).equals(Buffer.from(previous, "utf8"))
	) {
		throw new Error("Project backup differs from the verified generation");
	}
	await checkUnchanged();
	await fs.rename(backupTemporaryPath, backupPath);
}

async function commitProjectFile(
	projectPath: string,
	contents: string,
	beforeCommit?: () => Promise<void | string>,
): Promise<void> {
	const targetPath = path.resolve(projectPath);
	const parentDir = path.dirname(targetPath);
	const backupPath = getProjectBackupPath(targetPath);
	const temporaryPath = createTemporaryPath(parentDir, "project");
	const backupTemporaryPath = createTemporaryPath(parentDir, "backup");
	const original = await existingFile(targetPath);
	const previous = await beforeCommit?.();
	const checkUnchanged = async () => {
		const current = await existingFile(targetPath);
		if (
			original?.ino !== current?.ino ||
			original?.dev !== current?.dev ||
			original?.ctimeNs !== current?.ctimeNs ||
			original?.mtimeNs !== current?.mtimeNs ||
			original?.size !== current?.size
		) {
			throw new Error("Project changed during save. Use Save As to keep your edits.");
		}
	};

	try {
		await writeSyncedTemporaryFile(
			temporaryPath,
			contents,
			original ? Number(original.mode & 0o777n) : undefined,
		);
		await checkUnchanged();
		await preservePreviousGeneration(
			targetPath,
			backupPath,
			backupTemporaryPath,
			previous,
			checkUnchanged,
		);
		await checkUnchanged();
		await fs.rename(temporaryPath, targetPath);
		await syncParentDirectory(parentDir);
		// Only checkpoint a validated project, never a corrupt file being replaced.
		if (typeof previous === "string") {
			await checkpointProject(targetPath, previous).catch((error) =>
				console.warn("Project saved, but history was unavailable", error),
			);
		}
	} finally {
		await Promise.all([
			fs.rm(temporaryPath, { force: true }).catch(() => undefined),
			fs.rm(backupTemporaryPath, { force: true }).catch(() => undefined),
		]);
	}
}

// Conflict recovery can run inside an existing save. Skip reserved candidates
// before entering the queue, rather than waiting on our own parent operation.
export async function publishNewProject(temporary: string, target: string) {
	if (pendingWrites.has(getQueueKey(target))) return false;
	let published = false;
	await queueProjectOperation([target], async () => {
		if (await hasProjectRecovery(target)) return;
		await fs.link(temporary, target);
		published = true;
	});
	return published;
}

export async function writeProjectFileAtomically(
	projectPath: string,
	contents: string,
	beforeCommit?: () => Promise<void | string>,
	rename?: { source: string; finish: () => Promise<void> },
): Promise<void> {
	const paths = rename ? [rename.source, projectPath] : [projectPath];
	return queueProjectOperation(paths, async () => {
		await commitProjectFile(projectPath, contents, beforeCommit);
		await rename?.finish();
	});
}

// Reserve every affected path before yielding. This also serializes A→B and B→A
// renames without taking nested locks in opposite orders.
export async function queueProjectOperation(paths: string[], operation: () => Promise<void>) {
	const keys = new Set(paths.map(getQueueKey));
	const previous = Array.from(keys, (key) => pendingWrites.get(key));
	const currentWrite = Promise.allSettled(previous).then(operation);
	for (const key of keys) pendingWrites.set(key, currentWrite);
	try {
		await currentWrite;
	} finally {
		for (const key of keys) {
			if (pendingWrites.get(key) === currentWrite) pendingWrites.delete(key);
		}
	}
}
