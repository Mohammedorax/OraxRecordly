import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { shell } from "electron";
import type { RecordingLibraryEntry } from "../../../src/types/recordingLibrary";
import { buildMediaUrl, getMediaServerBaseUrl } from "../../mediaServer";
import { rememberApprovedLocalReadPath } from "../project/manager";
import { getRecordingsDir } from "../utils";

let mutation = Promise.resolve();
const undoBatches = new Map<string, { bundle: string; files: string[] }>();
const isRecording = (name: string) =>
	/\.(mp4|mov|webm|mkv|m4v)$/i.test(name) && !/[.-]webcam[.-]/i.test(name);

/**
 * Finished exports land in the recordings root; new footage lands in its cache
 * folder. Both are part of the library, and an export must not show up as
 * footage to edit again.
 */
const EXPORT_FILE_PATTERN = /^export[-_ ]/i;
const RECORDING_CACHE_DIR_NAME = "Cache";
const PENDING_PREFIX = ".recordly-removing-";

async function isDirectory(directory: string) {
	try {
		// Never follow a Cache symlink or junction into a different library.
		return (await fs.lstat(directory)).isDirectory();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function getLibraryDirectories(root: string): string[] {
	return [root, path.join(root, RECORDING_CACHE_DIR_NAME)];
}

function isSelectableRecordingPath(candidate: string, root: string): boolean {
	const directory = path.dirname(candidate);
	const inRoot = directory === root;
	const inCache = directory === path.join(root, RECORDING_CACHE_DIR_NAME);
	if (!inRoot && !inCache) return false;
	if (inRoot && EXPORT_FILE_PATTERN.test(path.basename(candidate))) return false;
	return isRecording(path.basename(candidate));
}

/**
 * The recorder names files `recording-<epochMs>`, so the capture *start* time is
 * recoverable from the name (mtime is the stop time). Falls back to mtime.
 */
const RECORDING_START_PATTERN = /^recording-(\d{10,})(?:-webcam)?$/i;
function getRecordedAtMs(fileName: string, fallbackMs: number): number {
	const dotIndex = fileName.lastIndexOf(".");
	const stem = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
	const match = RECORDING_START_PATTERN.exec(stem);
	const parsed = match ? Number.parseInt(match[1], 10) : Number.NaN;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

export function listRecordings(
	includeSources = false,
	onlyPaths?: ReadonlySet<string>,
): Promise<RecordingLibraryEntry[]> {
	const task = mutation.then(async () => {
		const root = await fs.realpath(await getRecordingsDir());
		const server = getMediaServerBaseUrl();
		if (!server) throw new Error("Media server is not ready. Try again.");
		let entries = await fs.readdir(root, { withFileTypes: true });
		let recovered = false;
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const staged = path.join(root, entry.name);
			if (/^\.recordly-removing-[A-Za-z0-9]{6}$/.test(entry.name)) {
				await recoverInterruptedRemoval(root, staged);
				recovered = true;
			}
			if (
				/^\.recordly-trash-[A-Za-z0-9]{6}$/.test(entry.name) &&
				![...undoBatches.values()].some((batch) => batch.bundle === staged)
			) {
				await shell.trashItem(staged);
			}
		}
		if (recovered) entries = await fs.readdir(root, { withFileTypes: true });
		const result: RecordingLibraryEntry[] = [];
		for (const directory of getLibraryDirectories(root)) {
			const isRoot = directory === root;
			if (!isRoot && !(await isDirectory(directory))) continue;
			const directoryEntries = isRoot
				? entries
				: await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
						if (error.code === "ENOENT") return [];
						throw error;
					});
			for (const entry of directoryEntries) {
				if (
					!entry.isFile() ||
					(isRoot && EXPORT_FILE_PATTERN.test(entry.name)) ||
					!(includeSources
						? /\.(mp4|mov|webm|mkv|m4v|wav|m4a|mp3|ogg|flac)$/i.test(entry.name)
						: isRecording(entry.name))
				)
					continue;
				const filePath = path.join(directory, entry.name);
				// A targeted import still uses the directory's exact spelling, eligibility
				// checks and recovery queue. Never stat or approve a caller-supplied path.
				if (onlyPaths && !onlyPaths.has(filePath)) continue;
				const stat = await fs.lstat(filePath).catch((error) => {
					if (error.code === "ENOENT") return null;
					throw error;
				});
				if (!stat?.isFile() || !stat.size) continue;
				await rememberApprovedLocalReadPath(filePath);
				result.push({
					path: filePath,
					name: entry.name,
					bytes: stat.size,
					createdAt: stat.mtimeMs,
					recordedAt: getRecordedAtMs(entry.name, stat.mtimeMs),
					url: buildMediaUrl(server, filePath),
				});
			}
		}
		return result.sort((a, b) => b.createdAt - a.createdAt);
	});
	mutation = task.then(
		() => undefined,
		() => undefined,
	);
	return task;
}

const COMPANION_SUFFIX =
	/(?:\.(?:system|mic|microphone|audio|webcam)\.(?:wav|webm|mp4|m4a)(?:\.json)?|\.record(?:ly|ing)-session\.json|-webcam\.(?:mp4|webm|mov|mkv|avi))$/i;

async function collectRecordingFiles(root: string, selected: Set<string>) {
	const files: string[] = [];
	for (const directory of getLibraryDirectories(root)) {
		const names = [...selected]
			.filter((file) => path.dirname(file) === directory)
			.map((file) => path.basename(file));
		if (!names.length) continue;
		if (!(await isDirectory(directory))) throw new Error("Recording directory unavailable");
		const available = new Set(
			(await fs.readdir(directory, { withFileTypes: true }))
				.filter((entry) => entry.isFile())
				.map((entry) => entry.name),
		);
		const exact = new Set<string>();
		const stems = new Set<string>();
		for (const name of names) {
			if (!available.has(name))
				throw new Error("Recording is missing or is not a regular file");
			exact.add(name);
			exact.add(`${name}.cursor.json`);
			stems.add(path.parse(name).name);
		}
		for (const name of available) {
			const suffix = COMPANION_SUFFIX.exec(name);
			if (exact.has(name) || (suffix && stems.has(name.slice(0, suffix.index)))) {
				files.push(path.join(directory, name));
			}
		}
	}
	return files;
}

async function restoreExclusive(staged: string, destination: string) {
	try {
		await fs.link(staged, destination);
	} catch (error) {
		if (
			!["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV"].includes(
				(error as NodeJS.ErrnoException).code ?? "",
			)
		)
			throw error;
		await fs.copyFile(staged, destination, constants.COPYFILE_EXCL);
	}
}

async function alreadyExists(file: string) {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

// The staging directory mirrors the library. Only a completed batch is renamed
// to .recordly-trash-*, so a crash mid-move cannot send a partial batch to Trash.
async function recoverInterruptedRemoval(root: string, pending: string) {
	for (const source of getLibraryDirectories(pending).reverse()) {
		if (!(await isDirectory(source))) continue;
		const destination = path.join(root, path.relative(pending, source));
		if (!(await isDirectory(destination))) continue;
		const entries = (await fs.readdir(source, { withFileTypes: true })).filter(
			(entry) =>
				entry.isFile() &&
				(isRecording(entry.name) ||
					COMPANION_SUFFIX.test(entry.name) ||
					entry.name.endsWith(".cursor.json")),
		);
		// Keep sidecars together with any conflicting take, rather than attaching
		// old audio or cursor telemetry to an unrelated, newer recording.
		const blocked = new Set<string>();
		for (const entry of entries) {
			if (await alreadyExists(path.join(destination, entry.name))) {
				blocked.add(recordingStem(entry.name));
			}
		}
		for (const entry of entries) {
			if (blocked.has(recordingStem(entry.name))) continue;
			const staged = path.join(source, entry.name);
			try {
				await restoreExclusive(staged, path.join(destination, entry.name));
				await fs.unlink(staged);
			} catch (error) {
				// Keep conflicting originals in place for recovery. Never replace a later take.
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		await fs.rmdir(source).catch((error) => {
			if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
		});
	}
}

function recordingStem(name: string) {
	const suffix = COMPANION_SUFFIX.exec(name);
	return suffix
		? name.slice(0, suffix.index)
		: path.parse(name.replace(/\.cursor\.json$/, "")).name;
}

/** Stage a bundle by rename for Undo; the next removal or app exit sends it to Trash. */
export function setRecordingsRemoved(paths: string[], removed: boolean): Promise<void> {
	const task = mutation.then(async () => {
		if (
			typeof removed !== "boolean" ||
			!Array.isArray(paths) ||
			!paths.length ||
			paths.some((value) => typeof value !== "string")
		)
			throw new Error("Invalid recording selection");
		const root = await fs.realpath(await getRecordingsDir());
		const selected = new Set(paths);
		for (const candidate of selected) {
			if (!isSelectableRecordingPath(candidate, root)) {
				throw new Error("Recording is outside the Videos library");
			}
		}
		const key = JSON.stringify([...selected].sort());
		if (!removed) {
			const batch = undoBatches.get(key);
			if (!batch)
				throw new Error(
					"This removal can no longer be undone. Restore the files from Trash.",
				);
			// Check every destination before restoring any file; never overwrite newer media.
			for (const file of batch.files) {
				if (await alreadyExists(file))
					throw new Error(
						"A file with this name already exists. Restore it from Trash instead.",
					);
			}
			const restored: string[] = [];
			if (
				batch.files.some((file) => path.dirname(file) !== root) &&
				!(await isDirectory(path.join(root, RECORDING_CACHE_DIR_NAME)))
			)
				throw new Error("Recording directory unavailable");
			try {
				for (const file of batch.files) {
					const staged = path.join(batch.bundle, path.relative(root, file));
					await restoreExclusive(staged, file);
					restored.push(file);
				}
			} catch (error) {
				await Promise.all(restored.map((file) => fs.unlink(file)));
				throw error;
			}
			undoBatches.delete(key);
			await fs.rm(batch.bundle, { recursive: true, force: true });
			return;
		}
		const files = await collectRecordingFiles(root, selected);
		await finishPendingTrash();
		const pending = await fs.mkdtemp(path.join(root, PENDING_PREFIX));
		const bundle = path.join(
			root,
			".recordly-trash-" + path.basename(pending).slice(PENDING_PREFIX.length),
		);
		try {
			if (files.some((file) => path.dirname(file) !== root))
				await fs.mkdir(path.join(pending, RECORDING_CACHE_DIR_NAME));
			for (const file of files) {
				await fs.rename(file, path.join(pending, path.relative(root, file)));
			}
			await fs.rename(pending, bundle);
			undoBatches.set(key, { bundle, files });
		} catch (error) {
			await recoverInterruptedRemoval(root, pending);
			throw error;
		}
	});
	mutation = task.catch(() => undefined);
	return task;
}

async function finishPendingTrash() {
	for (const [key, batch] of undoBatches) {
		await shell.trashItem(batch.bundle);
		undoBatches.delete(key);
	}
}
export function clearRecordingTrashUndo() {
	const task = mutation.then(finishPendingTrash);
	mutation = task.catch(() => undefined);
	return task;
}
