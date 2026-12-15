import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { buildSpeechEnhancementFilter } from "../../../src/lib/audioEnhancement";
import { rememberApprovedLocalReadPath, resolveApprovedLocalMediaPath } from "../project/manager";
import { getRecordingsDir } from "../utils";
import { getFfmpegBinaryPath } from "./binary";

const execFileAsync = promisify(execFile);
export const SPEECH_FILTER = buildSpeechEnhancementFilter();

let queue: Promise<void> = Promise.resolve();
const pending = new Map<string, Promise<string>>();

// A timed-out or crashed export can leave its uniquely named partial file behind.
const MAX_RENDER_TIME_MS = 2 * 60 * 60 * 1000;
const PARTIAL_RETENTION_MS = 24 * 60 * 60 * 1000;
let lastSweep = 0;

async function removeStaleSpeechPartials(directory: string) {
	const now = Date.now();
	if (now - lastSweep < 60 * 60 * 1000) return;
	lastSweep = now;
	try {
		for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
			if (!entry.isFile() || !/^[a-f0-9-]{36}\.part\.flac$/i.test(entry.name)) continue;
			const partial = path.join(directory, entry.name);
			const stat = await fs.lstat(partial).catch(() => null);
			if (stat?.isFile() && now - stat.mtimeMs > PARTIAL_RETENTION_MS) {
				await fs.rm(partial, { force: true }).catch(() => undefined);
			}
		}
	} catch (error) {
		console.warn("Could not sweep partial speech enhancement files:", error);
	}
}

async function renderSpeechCopy(source: string, output: string, filter: string) {
	const directory = path.dirname(output);
	await fs.mkdir(directory, { recursive: true });
	await removeStaleSpeechPartials(directory);
	const temporary = path.join(path.dirname(output), `${randomUUID()}.part.flac`);
	try {
		const cached = await fs.stat(output).catch(() => null);
		if (!cached?.isFile() || !cached.size) {
			await execFileAsync(
				getFfmpegBinaryPath(),
				[
					"-nostdin",
					"-hide_banner",
					"-loglevel",
					"error",
					"-protocol_whitelist",
					"file,pipe",
					"-i",
					source,
					"-map",
					"0:a:0",
					"-map_metadata",
					"-1",
					"-filter_threads",
					"1",
					"-af",
					filter,
					"-c:a",
					"flac",
					"-compression_level",
					"3",
					"-threads",
					"1",
					temporary,
				],
				{ windowsHide: true, timeout: MAX_RENDER_TIME_MS },
			);
			await fs.rename(temporary, output);
		}
		await rememberApprovedLocalReadPath(output);
		return output;
	} finally {
		await fs.rm(temporary, { force: true });
	}
}

export function isSpeechStorageFull(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const { code, stderr } = error as { code?: unknown; stderr?: unknown };
	return (
		code === "ENOSPC" ||
		code === "EDQUOT" ||
		(typeof stderr === "string" &&
			/no space left on device|disk (?:is )?full|not enough space on the disk|disk quota exceeded/i.test(
				stderr,
			))
	);
}

export async function enhanceSpeechAudio(input: string, options?: unknown): Promise<string> {
	const source = await resolveApprovedLocalMediaPath(input);
	if (!source) throw new Error("Audio source is unavailable");
	const filter = buildSpeechEnhancementFilter(options);
	const stat = await fs.stat(source);
	const key = createHash("sha256")
		.update(JSON.stringify([source, stat.size, stat.mtimeMs, filter]))
		.digest("hex");
	const output = path.join(await getRecordingsDir(), "enhanced-audio", `${key}.flac`);
	const existing = pending.get(output);
	if (existing) return existing;
	const job = queue
		.then(() => renderSpeechCopy(source, output, filter))
		.finally(() => pending.delete(output));
	queue = job.then(
		() => undefined,
		() => undefined,
	);
	pending.set(output, job);
	return job;
}
