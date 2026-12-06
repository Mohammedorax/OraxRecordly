import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { releaseExportActivity } from "../../exportPowerGuard";
import { journalExportTemp, removeExportTempJournal } from "./exportTempJournal";
import { getExportWorkingDirectory } from "./exportWorkingDirectory";

type ExportStreamSession = {
	streamId: string;
	tempPath: string;
	rendererId?: number;
	fileHandle: fs.promises.FileHandle;
	bytesWritten: number;
	highestWatermark: number;
	writeQueue: Promise<void>;
	aborted: boolean;
	closePromise?: Promise<ExportStreamResult>;
};

type ExportStreamResult = { tempPath: string | null; bytesWritten: number };

type ExportOwnership = { sessionDir?: string; rendererId?: number };
type OwnedExport = ExportOwnership & {
	journal: Promise<string | undefined>;
	ownsWorkspace: boolean;
};

const exportStreamSessions = new Map<string, ExportStreamSession>();

const EXTENSION_ALLOWLIST = /^[a-z0-9]{1,8}$/;
const SESSION_DIR_PREFIX = "recordly-export-";

// Paths that the export pipeline itself produced (stream temp files plus any
// successor temp files returned by main-process helpers such as
// muxNativeVideoExportAudio). Every renderer-facing handler that moves or
// deletes a path must assert membership here before touching disk, so a
// compromised renderer can never route arbitrary file paths into the IPC.
const ownedExportPaths = new Map<string, OwnedExport>();
const ownedExportOperations = new Map<string, Promise<unknown>>();

function normalizeOwnedPath(candidate: string): string {
	return path.resolve(candidate);
}

export async function registerOwnedExportPath(
	candidate: string,
	ownership: ExportOwnership = {},
	existingJournal?: string,
): Promise<void> {
	const tempPath = normalizeOwnedPath(candidate);
	if (ownedExportPaths.has(tempPath)) return;
	const journal = existingJournal
		? Promise.resolve(existingJournal)
		: journalExportTemp(tempPath);
	ownedExportPaths.set(tempPath, { ...ownership, journal, ownsWorkspace: !!existingJournal });
	await journal;
}

async function removeEmptyExportDirectory(sessionDir?: string): Promise<boolean> {
	if (!sessionDir) return true;
	try {
		await fsp.rmdir(sessionDir);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return true;
		if (code !== "ENOTEMPTY" && code !== "EEXIST") {
			console.warn("[export] Could not remove the empty export directory", error);
		}
		return false;
	}
}

export async function releaseOwnedExportPath(candidate: string): Promise<void> {
	const tempPath = normalizeOwnedPath(candidate);
	const ownership = ownedExportPaths.get(tempPath);
	ownedExportPaths.delete(tempPath);
	const removedDirectory = await removeEmptyExportDirectory(ownership?.sessionDir);
	// An encoder or antivirus can briefly hold scratch files after a successful save.
	// Keep their original recovery record until the workspace can actually be reclaimed.
	if (ownership?.ownsWorkspace && !removedDirectory) return;
	await removeExportTempJournal(await ownership?.journal).catch((error) => {
		console.warn("[export] Could not remove a temporary export journal", error);
	});
}

export async function replaceOwnedExportPath(previous: string, next: string): Promise<void> {
	const ownership = ownedExportPaths.get(normalizeOwnedPath(previous));
	await registerOwnedExportPath(next, {
		rendererId: ownership?.rendererId,
		sessionDir:
			path.dirname(normalizeOwnedPath(next)) === ownership?.sessionDir
				? ownership.sessionDir
				: undefined,
	});
	await releaseOwnedExportPath(previous);
}

export async function withOwnedExportPath<T>(
	candidate: string,
	operation: () => Promise<T>,
): Promise<{ result: T } | null> {
	const tempPath = normalizeOwnedPath(candidate);
	if (!ownedExportPaths.has(tempPath)) return null;
	if (ownedExportOperations.has(tempPath)) return null;
	if (
		Array.from(exportStreamSessions.values()).some((session) => session.tempPath === tempPath)
	) {
		return null;
	}
	const pending = Promise.resolve().then(operation);
	ownedExportOperations.set(tempPath, pending);
	try {
		return { result: await pending };
	} finally {
		ownedExportOperations.delete(tempPath);
	}
}

export async function moveOwnedExportPath(
	candidate: string,
	move: () => Promise<void>,
): Promise<boolean> {
	const tempPath = normalizeOwnedPath(candidate);
	const moved = await withOwnedExportPath(tempPath, async () => {
		await move();
		await releaseOwnedExportPath(tempPath);
	});
	return moved !== null;
}

export async function discardOwnedExportPath(candidate: string): Promise<boolean> {
	const tempPath = normalizeOwnedPath(candidate);
	const pending = ownedExportOperations.get(tempPath);
	if (pending) {
		await pending.catch(() => undefined);
		return discardOwnedExportPath(tempPath);
	}
	const discarded = await withOwnedExportPath(tempPath, async () => {
		await fsp.rm(tempPath, { force: true });
		await releaseOwnedExportPath(tempPath);
	});
	return discarded !== null;
}

export function isOwnedExportPath(candidate: string): boolean {
	return ownedExportPaths.has(normalizeOwnedPath(candidate));
}

/** Used by the export power guard to keep the machine awake while streaming. */
export function getActiveExportStreamCount(): number {
	return exportStreamSessions.size;
}

function generateStreamId() {
	return `recordly-export-stream-${randomUUID()}`;
}

export async function openExportStream(
	options?: { extension?: string },
	rendererId?: number,
): Promise<{
	streamId: string;
	tempPath: string;
}> {
	const extension = options?.extension ?? "mp4";
	if (!EXTENSION_ALLOWLIST.test(extension)) {
		throw new Error(`Invalid export stream extension: ${extension}`);
	}
	const streamId = generateStreamId();

	// Per-session 0700 directory defeats TOCTOU/symlink races on shared
	// tempdirs (e.g. /tmp on Linux): only the current user can enter the dir,
	// so an adversary cannot pre-plant a symlink at the file path.
	const sessionDir = await fsp.mkdtemp(
		path.join(await getExportWorkingDirectory(), SESSION_DIR_PREFIX),
	);
	try {
		await fsp.chmod(sessionDir, 0o700);
	} catch {
		// chmod is a defense-in-depth on platforms where mkdtemp already sets
		// a safe mode. Non-Linux filesystems may ignore mode bits entirely.
	}
	const tempPath = path.join(sessionDir, `${streamId}.${extension}`);
	let fileHandle: fs.promises.FileHandle;
	try {
		fileHandle = await fsp.open(
			tempPath,
			fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL,
			0o600,
		);
	} catch (error) {
		await removeEmptyExportDirectory(sessionDir);
		throw error;
	}

	exportStreamSessions.set(streamId, {
		streamId,
		tempPath,
		rendererId,
		fileHandle,
		bytesWritten: 0,
		highestWatermark: 0,
		writeQueue: Promise.resolve(),
		aborted: false,
	});
	await registerOwnedExportPath(tempPath, { sessionDir, rendererId });

	return { streamId, tempPath };
}

export async function writeToExportStream(
	streamId: string,
	position: number,
	chunk: Uint8Array,
): Promise<void> {
	const session = exportStreamSessions.get(streamId);
	if (!session) {
		throw new Error(`Export stream not found: ${streamId}`);
	}

	if (session.closePromise) {
		throw new Error("Export stream is closing");
	}

	// Serialize writes against the session to keep byte counters consistent when
	// the renderer issues concurrent chunks.
	const previous = session.writeQueue;
	const next = previous.then(async () => {
		if (session.aborted) {
			return;
		}
		const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		let offset = 0;
		while (offset < buffer.byteLength) {
			const { bytesWritten } = await session.fileHandle.write(
				buffer,
				offset,
				buffer.byteLength - offset,
				position + offset,
			);
			if (bytesWritten === 0) throw new Error("Export write made no progress");
			offset += bytesWritten;
		}
		session.bytesWritten += buffer.byteLength;
		const end = position + buffer.byteLength;
		if (end > session.highestWatermark) {
			session.highestWatermark = end;
		}
	});
	session.writeQueue = next;
	await next;
}

export async function closeExportStream(
	streamId: string,
	options?: { abort?: boolean },
): Promise<ExportStreamResult> {
	const session = exportStreamSessions.get(streamId);
	if (!session) {
		throw new Error(`Export stream not found: ${streamId}`);
	}

	if (session.closePromise) throw new Error("Export stream is closing");
	session.aborted = options?.abort === true;
	session.closePromise = finishExportStream(session);
	return session.closePromise;
}

async function finishExportStream(session: ExportStreamSession): Promise<ExportStreamResult> {
	let failure: Error | undefined;
	try {
		await session.writeQueue;
	} catch (error) {
		failure = error instanceof Error ? error : new Error(String(error));
	}

	try {
		await session.fileHandle.close();
	} catch (error) {
		failure ??= error instanceof Error ? error : new Error(String(error));
	}

	exportStreamSessions.delete(session.streamId);
	releaseExportActivity(`stream:${session.streamId}`);

	if (session.aborted || failure) {
		try {
			await discardOwnedExportPath(session.tempPath);
		} catch (error) {
			console.warn("[export] Could not remove an aborted export", error);
		}
		// Aborted streams return `tempPath: null` so callers cannot accidentally
		// reuse a path that no longer references a file on disk (or, worse, a
		// path a later session may recycle).
		if (failure && !session.aborted) throw failure;
		return { tempPath: null, bytesWritten: 0 };
	}

	return {
		tempPath: session.tempPath,
		bytesWritten: session.highestWatermark,
	};
}

export function hasExportStream(streamId: string): boolean {
	return exportStreamSessions.has(streamId);
}

export async function cleanupAllExportStreams(rendererId?: number): Promise<void> {
	const matches = (id?: number) => rendererId === undefined || rendererId === id;
	const sessions = [...exportStreamSessions.values()].filter((session) =>
		matches(session.rendererId),
	);
	const paths = [...ownedExportPaths].filter(([, ownership]) => matches(ownership.rendererId));
	await Promise.allSettled(
		sessions.map((session) => {
			session.aborted = true;
			return session.closePromise ?? closeExportStream(session.streamId, { abort: true });
		}),
	);
	await Promise.allSettled(
		paths.map(async ([tempPath]) => {
			try {
				await discardOwnedExportPath(tempPath);
			} catch (error) {
				console.warn("[export] Could not remove abandoned export", error);
			}
		}),
	);
}
