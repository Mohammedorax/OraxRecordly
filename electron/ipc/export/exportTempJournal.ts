import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { app } from "electron";

const JOURNAL_DIRECTORY = "export-temp-journal";
const JOURNAL_NAME = /^(\d{1,10})-[a-f0-9-]{36}\.json$/;
const STREAM_DIRECTORY = /^recordly-export-[a-z0-9]{6}$/i;
const STREAM_FILE = /^recordly-export-stream-[a-f0-9-]{36}(?:-final)?\.[a-z0-9]{1,8}$/i;
const NATIVE_FILE = /^recordly-(?:export|static-layout)-[a-z0-9-]+\.mp4$/i;

function getJournalDirectory(): string {
	return path.join(app.getPath("userData"), JOURNAL_DIRECTORY);
}

function getRecoverableArtifact(
	tempPath: string,
): { tempPath: string; sessionDir?: string } | null {
	if (!path.isAbsolute(tempPath)) return null;
	const tempRoot = path.resolve(app.getPath("temp"));
	const candidate = path.resolve(tempPath);
	const parts = path.relative(tempRoot, candidate).split(path.sep);
	if (parts.length === 1 && NATIVE_FILE.test(parts[0])) return { tempPath: candidate };
	if (parts.length === 2 && STREAM_DIRECTORY.test(parts[0]) && STREAM_FILE.test(parts[1])) {
		return { tempPath: candidate, sessionDir: path.dirname(candidate) };
	}
	return null;
}

export async function journalExportTemp(tempPath: string): Promise<string | undefined> {
	try {
		if (!getRecoverableArtifact(tempPath)) return undefined;
		const directory = getJournalDirectory();
		await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		const journalPath = path.join(directory, `${process.pid}-${randomUUID()}.json`);
		await fs.writeFile(journalPath, JSON.stringify({ tempPath }), { flag: "wx", mode: 0o600 });
		return journalPath;
	} catch (error) {
		console.warn("[export] Could not record a temporary export for crash recovery", error);
		return undefined;
	}
}

export async function removeExportTempJournal(journalPath?: string): Promise<void> {
	if (journalPath) await fs.rm(journalPath, { force: true });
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
			};
			const artifact =
				typeof data?.tempPath === "string" ? getRecoverableArtifact(data.tempPath) : null;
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
