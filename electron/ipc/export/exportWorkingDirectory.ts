import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { app } from "electron";

const directoryPrefix = ".oraxrecordly-export-";
type Settings = { active: string | null; roots: string[] };

function settingsPath() {
	return path.join(app.getPath("userData"), "export-working-directory.json");
}

async function readSettings(): Promise<Settings> {
	try {
		const data = JSON.parse(await fs.readFile(settingsPath(), "utf8"));
		const roots: string[] = Array.isArray(data?.roots)
			? data.roots.filter(
					(root: unknown) =>
						typeof root === "string" &&
						path.isAbsolute(root) &&
						/^\.oraxrecordly-export-[a-z0-9]{6}$/i.test(path.basename(root)),
				)
			: [];
		return { roots, active: roots.includes(data?.active) ? data.active : null };
	} catch (error) {
		if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
			throw error;
		return { active: null, roots: [] };
	}
}

async function isOriginalDirectory(directory: string) {
	const canonical = await fs.realpath(directory).catch(() => null);
	return (
		canonical !== null &&
		path.relative(directory, canonical) === "" &&
		(await fs.lstat(directory).catch(() => null))?.isDirectory() === true
	);
}

export async function getExportWorkingDirectorySettings() {
	const { active } = await readSettings();
	return { path: active ?? app.getPath("temp"), custom: active !== null };
}

export class ExportWorkingFolderUnavailable extends Error {
	constructor(readonly directory: string) {
		super(
			"Export working folder unavailable. Reconnect the drive or choose a folder in Settings.",
		);
	}
}

export async function getExportWorkingDirectory() {
	const { path: directory, custom } = await getExportWorkingDirectorySettings();
	if (custom) {
		if (!(await isOriginalDirectory(directory)))
			throw new ExportWorkingFolderUnavailable(directory);
		await fs.access(directory, fs.constants.W_OK).catch(() => {
			throw new ExportWorkingFolderUnavailable(directory);
		});
	}
	return directory;
}

// Old roots are retained so pending saves and crash journals survive a folder change.
export async function findExportWorkingRoot(candidate: string) {
	if (!path.isAbsolute(candidate)) return null;
	const systemTemp = path.resolve(app.getPath("temp"));
	const inside = (root: string) => {
		const relative = path.relative(root, candidate);
		return (
			relative !== "" &&
			relative !== ".." &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative)
		);
	};
	const { roots } = await readSettings();
	const custom = roots.find(inside);
	if (custom) return (await isOriginalDirectory(custom)) ? custom : null;
	return inside(systemTemp) ? systemTemp : null;
}

let pendingUpdate: Promise<void> = Promise.resolve();
export function setExportWorkingFolder(parent: string | null) {
	const result = pendingUpdate.then(async () => {
		const settings = await readSettings();
		let created: string | undefined;
		const file = settingsPath();
		const partial = `${file}.${randomUUID()}.tmp`;
		try {
			if (parent) {
				const canonical = await fs.realpath(parent);
				const existing = settings.roots.find(
					(root) => path.relative(path.dirname(root), canonical) === "",
				);
				if (existing && (await isOriginalDirectory(existing))) {
					settings.active = existing;
				} else {
					created = await fs.mkdtemp(path.join(canonical, directoryPrefix));
					settings.roots.unshift(created);
					settings.active = created;
				}
			} else {
				settings.active = null;
			}
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(partial, JSON.stringify(settings), { mode: 0o600, flag: "wx" });
			await fs.rename(partial, file);
		} catch (error) {
			if (created) await fs.rmdir(created).catch(() => undefined);
			throw error;
		} finally {
			await fs.rm(partial, { force: true }).catch(() => undefined);
		}
		return { path: settings.active ?? app.getPath("temp"), custom: settings.active !== null };
	});
	pendingUpdate = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}
