import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

type Options = {
	exclusive?: boolean;
	validate?: (file: string) => Promise<void>;
	checkActive?: () => void;
};

function partialPath(destination: string) {
	return path.join(path.dirname(destination), `.recordly-partial-${randomUUID()}.tmp`);
}

async function checkSpace(directory: string, bytes: number) {
	const stats = await fs.statfs(directory).catch(() => null);
	if (stats && stats.bavail * stats.bsize < bytes) {
		throw Object.assign(new Error("Insufficient space for the completed export"), {
			code: "ENOSPC",
		});
	}
}

async function flush(file: string) {
	const handle = await fs.open(file, "r+");
	try {
		const stats = await handle.stat();
		if (!stats.isFile() || !stats.size) throw new Error("Empty or invalid export");
		await handle.sync();
		return stats.size;
	} finally {
		await handle.close();
	}
}

async function removeSource(file: string) {
	await fs.unlink(file).catch((error) => {
		console.warn("[export] Could not remove a published temporary file", error);
	});
}

async function ensureRegularFile(file: string) {
	const info = await fs.lstat(file);
	if (!info.isFile()) throw new Error("Expected a regular export file");
	return info;
}

async function destinationState(file: string) {
	try {
		const info = await ensureRegularFile(file);
		return [info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs].join(":");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const linkFallback = new Set(["EXDEV", "ENOSYS", "EPERM", "ENOTSUP", "EOPNOTSUPP"]);

// Hard links publish complete, synced bytes without replacing a simultaneous
// save. Filesystems without link support still require exclusive creation.
async function publishNew(source: string, target: string, bytes: number, options: Options) {
	try {
		options.checkActive?.();
		await fs.link(source, target);
	} catch (error) {
		if (!linkFallback.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
		await checkSpace(path.dirname(target), bytes);
		options.checkActive?.();
		await fs.copyFile(source, target, constants.COPYFILE_EXCL);
		if ((await flush(target)) !== bytes) throw new Error("Incomplete export copy");
	}
	await removeSource(source);
}

/** Only an explicit, confirmed destination may replace a previous file. */
export async function moveExportedTempFile(source: string, target: string, options: Options = {}) {
	const directory = path.dirname(target);
	await fs.mkdir(directory, { recursive: true });
	const original = options.exclusive ? null : await destinationState(target);
	await ensureRegularFile(source);
	const bytes = await flush(source);
	options.checkActive?.();
	await options.validate?.(source);
	options.checkActive?.();
	if (original === null) return publishNew(source, target, bytes, options);
	const replace = async (file: string) => {
		if (original !== (await destinationState(target)))
			throw new Error("Export destination changed while saving");
		options.checkActive?.();
		await fs.rename(file, target);
	};
	try {
		await replace(source);
		return;
	} catch (error) {
		if (!["EXDEV", "EPERM", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? ""))
			throw error;
	}
	// Never move a good destination out of the way: if the final atomic
	// replacement is not possible, leave both originals available for retry.
	await checkSpace(directory, bytes);
	const partial = partialPath(target);
	options.checkActive?.();
	await fs.copyFile(source, partial, constants.COPYFILE_EXCL);
	try {
		if ((await flush(partial)) !== bytes) throw new Error("Incomplete export copy");
		await replace(partial);
	} catch (error) {
		await fs.unlink(partial).catch(() => undefined);
		throw error;
	}
	await removeSource(source);
}

export async function saveExportBuffer(data: ArrayBuffer, target: string, options: Options = {}) {
	const directory = path.dirname(target);
	await fs.mkdir(directory, { recursive: true });
	const original = await destinationState(target);
	await checkSpace(directory, data.byteLength);
	const partial = partialPath(target);
	const handle = await fs.open(partial, "wx", 0o600);
	try {
		try {
			await handle.writeFile(Buffer.from(data));
		} finally {
			await handle.close();
		}
		if (original !== (await destinationState(target)))
			throw new Error("Export destination changed while writing");
		await moveExportedTempFile(partial, target, { ...options, exclusive: original === null });
	} catch (error) {
		await fs.unlink(partial).catch(() => undefined);
		throw error;
	}
}
