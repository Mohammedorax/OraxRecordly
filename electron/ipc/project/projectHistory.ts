import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const FIVE_MINUTES = 300_000;
const DAY = 86_400_000;
const HISTORY_FILE = /^(\d{13})-([a-f0-9]{64})\.recordly\.bak$/;
const diskReserve = 2 * 1024 ** 3;

function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

export function historyDirectory(file: string) {
	const name = path.basename(file);
	const key = process.platform === "win32" ? name.toLowerCase() : name;
	return path.join(path.dirname(file), `.recordly-history-${digest(key).slice(0, 32)}`);
}

type Snapshot = { file: string; time: number; hash: string };

async function list(file: string): Promise<Snapshot[]> {
	const dir = historyDirectory(file);
	const stats = await fs.lstat(dir);
	if (!stats.isDirectory()) throw new Error("Invalid project history folder");
	const snapshots: Snapshot[] = [];
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const match = HISTORY_FILE.exec(entry.name);
		if (!match || !entry.isFile()) continue;
		snapshots.push({
			file: path.join(dir, entry.name),
			time: Number(match[1]),
			hash: match[2],
		});
	}
	return snapshots.sort((a, b) => b.time - a.time);
}

async function readVerified(entry: Snapshot) {
	if (!(await fs.lstat(entry.file)).isFile()) return null;
	const contents = await fs.readFile(entry.file, "utf8");
	return digest(contents) === entry.hash ? contents : null;
}

// Select the ten most recent checkpoints and the most recent checkpoint
// from each of seven calendar days. An entry can serve both purposes.
function expired(entries: Snapshot[]) {
	const days = new Set<number>();
	return entries.filter(({ time }, index) => {
		const day = Math.floor(time / DAY);
		const daily = days.size < 7 && !days.has(day);
		if (daily) days.add(day);
		return !daily && index >= 10;
	});
}

export async function checkpointProject(file: string, previous: string, now = Date.now()) {
	const dir = historyDirectory(file);
	const disk = await fs.statfs(path.dirname(file));
	if (disk.bavail * disk.bsize < diskReserve + Buffer.byteLength(previous)) return;
	try {
		await fs.mkdir(dir, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const existing = await list(file);
	const last = existing[0];
	if (
		last &&
		now >= last.time &&
		now - last.time < FIVE_MINUTES &&
		Math.floor(last.time / DAY) === Math.floor(now / DAY)
	)
		return;
	const hash = digest(previous);
	if (last?.hash === hash && (await readVerified(last)) !== null) return;
	const entry = { file: path.join(dir, `${now}-${hash}.recordly.bak`), time: now, hash };
	// Incomplete checkpoint files never pass verification. No prior generation
	// is evicted until the new one is flushed, closed and verified.
	await fs.writeFile(entry.file, previous, { flag: "wx", mode: 0o600, flush: true });
	if ((await readVerified(entry)) === null) throw new Error("Could not verify project history");
	for (const old of expired([entry, ...existing])) {
		if ((await readVerified(old)) !== null) await fs.unlink(old.file);
	}
}

export async function* readProjectHistory(file: string) {
	const entries = await list(file).catch(() => []);
	for (const entry of entries) {
		const contents = await readVerified(entry).catch(() => null);
		if (contents !== null) yield { contents, modified: new Date(entry.time) };
	}
}

// The directory may contain user files or damaged checkpoints, so only send
// individual verified application snapshots to the OS recycle bin.
export async function trashProjectHistory(file: string, trash: (file: string) => Promise<void>) {
	const entries = await list(file).catch((error) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	});
	if (!entries) return;
	for (const entry of entries) {
		if ((await readVerified(entry)) !== null) await trash(entry.file);
	}
	// A nonempty directory intentionally continues to reserve the name.
	await fs.rmdir(historyDirectory(file)).catch((error) => {
		if (
			!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")
		)
			throw error;
	});
}

// Transfer only our verified records. Never move a folder containing unrelated
// data or replace a history directory left by a different project.
export async function transferProjectHistory(source: string, target: string) {
	const entries = await list(source).catch(() => []);
	if (!entries.length) return;
	const dest = historyDirectory(target);
	try {
		await fs.mkdir(dest, { mode: 0o700 });
		for (const entry of entries) {
			const contents = await readVerified(entry);
			if (contents === null) continue;
			const copy = { ...entry, file: path.join(dest, path.basename(entry.file)) };
			await fs.writeFile(copy.file, contents, { flag: "wx", mode: 0o600, flush: true });
			if ((await readVerified(copy)) !== null && (await readVerified(entry)) !== null)
				await fs.unlink(entry.file);
		}
		await fs.rmdir(historyDirectory(source)).catch(() => undefined);
	} catch (error) {
		console.warn("Project renamed. Some history was kept at the original location.", error);
	}
}
