import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import { findExportWorkingRoot, getExportWorkingDirectory } from "./exportWorkingDirectory";

const JOURNAL_DIRECTORY = "export-temp-journal";
const JOURNAL_NAME = /^(\d{1,10})-[a-f0-9-]{36}\.json$/;
const STREAM_DIRECTORY = /^recordly-export-[a-z0-9]{6}$/i;
const STREAM_FILE = /^recordly-export-stream-[a-f0-9-]{36}(?:-final)?\.[a-z0-9]{1,8}$/i;
const NATIVE_FILE = /^recordly-(?:export|static-layout)-[a-z0-9-]+\.mp4$/i;

const STATIC_DIRECTORY = /^recordly-static-layout-[a-z0-9]{6}$/i;
const STATIC_OUTPUT = /^video(?:-final)*\.mp4$/;

function getJournalDirectory(): string {
	return path.join(app.getPath("userData"), JOURNAL_DIRECTORY);
}

async function getRecoverableArtifact(
	tempPath: string,
): Promise<{ tempPath: string; sessionDir?: string } | null> {
	if (!path.isAbsolute(tempPath)) return null;
	const tempRoot = await findExportWorkingRoot(tempPath);
	if (!tempRoot) return null;
	const candidate = path.resolve(tempPath);
	const parts = path.relative(tempRoot, candidate).split(path.sep);
	if (parts.length === 1 && NATIVE_FILE.test(parts[0])) return { tempPath: candidate };
	if (
		parts.length === 2 &&
		((STREAM_DIRECTORY.test(parts[0]) && STREAM_FILE.test(parts[1])) ||
			(STATIC_DIRECTORY.test(parts[0]) && STATIC_OUTPUT.test(parts[1])))
	) {
		return { tempPath: candidate, sessionDir: path.dirname(candidate) };
	}
	return null;
}

async function writeJournal(data: object) {
	const directory = getJournalDirectory();
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	const journalPath = path.join(directory, `${process.pid}-${randomUUID()}.json`);
	await fs.writeFile(journalPath, JSON.stringify(data), { flag: "wx", mode: 0o600 });
	return journalPath;
}

export async function journalExportTemp(tempPath: string): Promise<string | undefined> {
	try {
		if (!(await getRecoverableArtifact(tempPath))) return undefined;
		return await writeJournal({ tempPath });
	} catch (error) {
		console.warn("[export] Could not record a temporary export for crash recovery", error);
		return undefined;
	}
}

export async function removeExportTempJournal(journalPath?: string): Promise<void> {
	if (journalPath) await fs.rm(journalPath, { force: true });
}

type StaticWorkspace = { directory: string; identity: string };
async function getWorkspaceIdentity(directory: string) {
	const stat = await fs.lstat(directory, { bigint: true });
	return stat.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
}

/** Allocate private parents for both intermediates and unfinalized MP4s. */
export async function createStaticExportWorkspace() {
	const root = await getExportWorkingDirectory();
	const directory = await fs.mkdtemp(path.join(root, "recordly-static-layout-"));
	let journal: string | undefined;
	try {
		const identity = await getWorkspaceIdentity(directory);
		if (!identity) throw new Error("Invalid temporary export directory");
		const workspace = { directory, identity };
		journal = await writeJournal({ workspace });
		const scratch = path.join(directory, "scratch");
		await fs.mkdir(scratch, { mode: 0o700 });
		return { ...workspace, journal, scratch };
	} catch (error) {
		await fs.rmdir(directory).catch(() => undefined);
		await removeExportTempJournal(journal);
		throw error;
	}
}

export async function cleanStaticWorkspace(workspace: StaticWorkspace, preserveOutput = false) {
	const root = await findExportWorkingRoot(workspace.directory);
	if (!root || !STATIC_DIRECTORY.test(path.relative(root, workspace.directory))) return false;
	const identity = await getWorkspaceIdentity(workspace.directory).catch((error) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
		throw error;
	});
	if (identity === "missing") return true;
	if (!identity || identity !== workspace.identity) return false;
	await fs.rm(path.join(workspace.directory, "scratch"), { recursive: true, force: true });
	if (preserveOutput) return true;
	await fs.rm(path.join(workspace.directory, "video.mp4"), { force: true });
	await fs.rm(path.join(workspace.directory, "video-final.mp4"), { force: true });
	// rmdir preserves any unexpected files placed here by the user.
	await fs.rmdir(workspace.directory).catch((error) => {
		if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? ""))
			throw error;
	});
	return true;
}

export async function discardStaticExportWorkspace(
	workspace: StaticWorkspace & { journal: string },
) {
	if (await cleanStaticWorkspace(workspace)) await removeExportTempJournal(workspace.journal);
}

function isProcessGone(pid: number): boolean {
	if (pid < 1 || pid === process.pid) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/** Reclaim only artifacts that a previous app process recorded as owned. */
export async function recoverAbandonedExportTemps(): Promise<void> {
	const directory = getJournalDirectory();
	const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	});
	for (const entry of entries) {
		const name = JOURNAL_NAME.exec(entry.name);
		if (!entry.isFile() || !name || !isProcessGone(Number(name[1]))) continue;
		const journalPath = path.join(directory, entry.name);
		try {
			const data = JSON.parse(await fs.readFile(journalPath, "utf8")) as {
				tempPath?: unknown;
				workspace?: Partial<StaticWorkspace>;
			};
			const workspace = data?.workspace;
			if (
				typeof workspace?.directory === "string" &&
				typeof workspace.identity === "string"
			) {
				if (
					await cleanStaticWorkspace({
						directory: workspace.directory,
						identity: workspace.identity,
					})
				) {
					await removeExportTempJournal(journalPath);
				}
				continue;
			}
			const artifact =
				typeof data?.tempPath === "string"
					? await getRecoverableArtifact(data.tempPath)
					: null;
			if (!artifact) continue;
			if (artifact.sessionDir) {
				const sessionDir = await fs.lstat(artifact.sessionDir).catch((error) => {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw error;
				});
				if (sessionDir && !sessionDir.isDirectory()) continue;
			}
			await fs.rm(artifact.tempPath, { force: true });
			if (artifact.sessionDir) {
				await fs.rmdir(artifact.sessionDir).catch((error) => {
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
				});
			}
			await removeExportTempJournal(journalPath);
		} catch (error) {
			console.warn("[export] Could not reclaim a temporary export", error);
		}
	}
}
