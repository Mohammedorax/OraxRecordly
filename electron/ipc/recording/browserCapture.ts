import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";
import { resolveRecordedVideoStoragePath } from "./storagePath";

const run = promisify(execFile);
const PART = /^\.recordly-capture-(\d+)-([a-f0-9-]{36})-(recording-\d+\.(?:webm|mp4))\.part$/;
type Validate = (file: string) => Promise<unknown>;
export type RecoveryIssue = {
	part: string;
	name: string;
	size: number;
	modified: Date;
	reason: "space" | "conflict" | "invalid" | "copy";
};
export type RecoveryChoice = "keep" | "retry" | "discard" | { copyTo: string };
type Review = (issue: RecoveryIssue) => Promise<RecoveryChoice>;
const RESERVE = 256 * 1024 ** 2;

// A crashed recovery may itself need recovery. Claim by moving the exact
// original to a fresh session name, so no separate lock can go stale.
function capturePart(directory: string, id: string, name: string) {
	return path.join(directory, `.recordly-capture-${process.pid}-${id}-${name}.part`);
}

function reservedBytes(bytes: number, bytesPerSecond = 0) {
	// Space for the output, overhead, and five seconds of input and output
	// while waiting for the next check and MediaRecorder's last chunk.
	return Math.ceil(bytes * 1.05) + Math.max(RESERVE, bytesPerSecond * 10.25);
}

async function checkDirectory(directory: string) {
	if (!(await fs.lstat(directory)).isDirectory()) throw new Error("Invalid recording directory");
}

// Publish exclusively. A second recording or an existing file with the same
// timestamp must never be silently replaced.
async function publish(source: string, target: string) {
	try {
		await fs.link(source, target);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"].includes(code ?? ""))
			throw error;
		await fs.copyFile(source, target, constants.COPYFILE_EXCL);
		// The fallback created a separate file. Flushing the source alone cannot
		// guarantee the copy is durable before the recovery input is removed.
		await syncFile(target);
	}
}

async function syncFile(file: string) {
	const handle = await fs.open(file, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export async function storeCompleteRecording(directory: string, name: unknown, data: ArrayBuffer) {
	await checkDirectory(directory);
	const target = resolveRecordedVideoStoragePath(directory, name);
	if (!data.byteLength) throw new Error("Empty recording");
	const temporary = path.join(directory, `.recordly-save-${randomUUID()}.tmp`);
	const handle = await fs.open(temporary, "wx", 0o600);
	try {
		try {
			await handle.writeFile(Buffer.from(data));
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch (error) {
		await fs.unlink(temporary).catch(() => undefined);
		throw error;
	}
	try {
		await publish(temporary, target);
	} catch (error) {
		// A timestamp collision does not make this new take disposable.
		throw Object.assign(
			new Error(`Recording could not be published. Saved copy: ${temporary}`),
			{ cause: error, code: (error as NodeJS.ErrnoException).code },
		);
	}
	await fs.unlink(temporary).catch(() => undefined);
	return target;
}

// Chromium emits live containers without a duration or seek index. Remux on
// disk without transcoding, including when the previous process ended mid-take.
async function materialize(part: string, name: string, ffmpeg: string, validate: Validate) {
	const directory = path.dirname(part);
	await checkDirectory(directory);
	const source = await fs.lstat(part);
	if (!source.isFile() || !source.size) throw new Error("Missing or invalid capture");
	const disk = await fs.statfs(directory).catch(() => null);
	if (disk && disk.bavail * disk.bsize < source.size * 1.05) {
		throw Object.assign(new Error("Insufficient space to remux the recording"), {
			code: "ENOSPC",
		});
	}
	const header = Buffer.alloc(65536);
	const file = await fs.open(part, "r");
	try {
		await file.read(header);
	} finally {
		await file.close();
	}
	const mp4 = name.endsWith(".mp4") || header.includes("V_MPEG4/ISO/AVC");
	const format = mp4 ? "mp4" : "webm";
	const target = resolveRecordedVideoStoragePath(
		directory,
		name.replace(/\.[^.]+$/, `.${format}`),
	);
	const temporary = `${part}.mux-${randomUUID()}`;
	try {
		// Avoid remuxing a long take over and over if a previous publish
		// completed just before a crash. publish() still enforces exclusivity.
		const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		});
		if (existing)
			throw Object.assign(new Error("Recording already exists"), { code: "EEXIST" });
		await run(
			ffmpeg,
			[
				"-nostdin",
				"-v",
				"error",
				"-n",
				"-protocol_whitelist",
				"file,pipe",
				"-f",
				name.endsWith(".mp4") ? "mov" : "matroska",
				"-i",
				part,
				"-map",
				"0:v:0",
				"-map",
				"0:a?",
				"-c",
				"copy",
				"-f",
				format,
				temporary,
			],
			{ ...HIDDEN_WINDOW_OPTIONS, timeout: 30 * 60_000 },
		);
		await validate(temporary);
		await syncFile(temporary);
		// A long remux may race with a restored/replaced recovery file. Do
		// not publish a stale prefix under the final name and block a retry.
		const latest = await fs.lstat(part);
		if (
			!latest.isFile() ||
			latest.dev !== source.dev ||
			latest.ino !== source.ino ||
			latest.size !== source.size ||
			latest.mtimeMs !== source.mtimeMs
		) {
			throw new Error("Recording changed during finalization");
		}
		await publish(temporary, target);
		const current = await fs.lstat(part).catch(() => null);
		if (
			current?.isFile() &&
			current.dev === source.dev &&
			current.ino === source.ino &&
			current.size === source.size &&
			current.mtimeMs === source.mtimeMs
		) {
			await fs.unlink(part).catch(() => undefined);
		}
		return target;
	} finally {
		await fs.rm(temporary, { force: true }).catch(() => undefined);
	}
}

export async function beginBrowserCapture(directory: string, name: string) {
	await checkDirectory(directory);
	resolveRecordedVideoStoragePath(directory, name);
	if (name.includes("-webcam")) throw new Error("Expected a desktop recording");
	const id = randomUUID();
	const part = capturePart(directory, id, name);
	const handle = await fs.open(part, "wx", 0o600);
	let writes = Promise.resolve();
	let closed = false;
	let readyToSave = false;
	let lastSync = 0;
	let bytesWritten = 0;
	let lastBytes = 0;
	let lowSpace = false;
	return {
		id,
		append(chunk: ArrayBuffer) {
			if (closed) throw new Error("Capture is closed");
			writes = writes.then(async () => {
				await handle.writeFile(Buffer.from(chunk));
				bytesWritten += chunk.byteLength;
				// Bound unsynced data even during high-bitrate bursts or a clock
				// adjustment. Avoid waiting two seconds to notice a full volume.
				const elapsed = Date.now() - lastSync;
				if (
					!lastSync ||
					elapsed < 0 ||
					elapsed >= 2000 ||
					bytesWritten - lastBytes >= 32 * 1024 ** 2
				) {
					await handle.datasync();
					const now = Date.now();
					const rate = lastSync
						? ((bytesWritten - lastBytes) * 1000) / Math.max(1000, now - lastSync)
						: 0;
					lastSync = now;
					lastBytes = bytesWritten;
					const disk = await fs.statfs(directory).catch(() => null);
					if (disk && disk.bavail * disk.bsize < reservedBytes(bytesWritten, rate))
						lowSpace = true;
				}
			});
			return writes.then(() => lowSpace);
		},
		async close(discard: boolean) {
			if (closed) throw new Error("Capture is closed");
			closed = true;
			const discarded = `${part}.discarded`;
			// Mark an explicit cancellation before waiting for pending disk operations.
			// A crash or a locked file must not turn cancellation into a recovered take.
			const marked = discard
				? await fs.rename(part, discarded).then(
						() => true,
						() => false,
					)
				: false;
			try {
				if (discard) await writes.catch(() => undefined);
				else {
					await writes;
					await handle.sync();
				}
			} finally {
				await handle.close();
			}
			if (discard) {
				await fs.unlink(marked ? discarded : part);
			} else {
				readyToSave = true;
			}
		},
		async save(ffmpeg: string, validate: Validate) {
			if (!readyToSave) throw new Error("Recording is not finalized");
			return materialize(part, name, ffmpeg, validate);
		},
	};
}

export async function recoverBrowserCaptures(
	directory: string,
	ffmpeg: string,
	validate: Validate,
	review?: Review,
) {
	await checkDirectory(directory);
	const recovered: string[] = [];
	const entries = await fs.readdir(directory, { withFileTypes: true });
	for (const entry of entries) {
		if (
			entry.isFile() &&
			entry.name.endsWith(".discarded") &&
			PART.test(entry.name.slice(0, -10))
		) {
			await fs.unlink(path.join(directory, entry.name)).catch(() => undefined);
		}
		const match = PART.exec(entry.name);
		if (!entry.isFile() || !match) continue;
		const pid = Number(match[1]);
		if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) continue;
		try {
			process.kill(pid, 0);
			continue;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
		}
		const original = path.join(directory, entry.name);
		const claimed = capturePart(directory, randomUUID(), match[3]);
		try {
			await fs.rename(original, claimed);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT")
				console.warn("Could not claim interrupted recording", error);
			continue;
		}
		try {
			const source = await fs.lstat(claimed);
			if (!source.isFile()) continue;
			// A second crash during muxing can leave a full-size scratch copy.
			// Only reclaim such a copy if the matching original is still present.
			for (const scratch of entries) {
				if (
					scratch.isFile() &&
					scratch.name.startsWith(`${entry.name}.mux-`) &&
					/^[a-f0-9-]{36}$/.test(scratch.name.slice(entry.name.length + 5))
				) {
					await fs.unlink(path.join(directory, scratch.name)).catch(() => undefined);
				}
			}
			let reason: RecoveryIssue["reason"] | undefined;
			for (;;) {
				if (reason !== "copy") {
					try {
						recovered.push(await materialize(claimed, match[3], ffmpeg, validate));
						break;
					} catch (error) {
						if (!review) throw error;
						const code = (error as NodeJS.ErrnoException).code;
						reason =
							code === "ENOSPC"
								? "space"
								: code === "EEXIST"
									? "conflict"
									: "invalid";
					}
				}
				if (!review) break;
				const choice = await review({
					part: claimed,
					name: match[3],
					size: source.size,
					modified: source.mtime,
					reason,
				});
				const current = await fs.lstat(claimed);
				if (
					!current.isFile() ||
					current.ino !== source.ino ||
					current.dev !== source.dev ||
					current.size !== source.size ||
					current.mtimeMs !== source.mtimeMs
				) {
					throw new Error("Recording changed during review");
				}
				reason = undefined;
				if (choice === "retry") continue;
				if (choice === "discard") {
					const discarded = `${claimed}.discarded`;
					await fs.rename(claimed, discarded);
					await fs.unlink(discarded);
				} else if (typeof choice === "object") {
					try {
						await fs.copyFile(claimed, choice.copyTo, constants.COPYFILE_EXCL);
						await syncFile(choice.copyTo);
					} catch {
						reason = "copy";
						continue;
					}
				}
				break;
			}
		} catch (error) {
			console.warn("Kept interrupted recording for recovery", entry.name, error);
		} finally {
			// Restore without replacing a new file. On non-linking volumes the
			// claim itself is a valid recovery input on the next launch.
			await fs
				.link(claimed, original)
				.then(() => fs.unlink(claimed))
				.catch(() => undefined);
		}
	}
	return recovered;
}
