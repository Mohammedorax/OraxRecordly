import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = path.join(os.tmpdir(), `recordly-export-stream-test-${Date.now()}`);

vi.mock("electron", () => ({
	app: {
		getPath: (key: string) => {
			if (key === "temp") {
				return TMP_ROOT;
			}
			if (key === "userData") return path.join(TMP_ROOT, "profile");
			throw new Error(`Unexpected app.getPath key: ${key}`);
		},
	},
}));

import {
	assertExportStreamOwner,
	cleanupAllExportStreams,
	closeExportStream,
	discardOwnedExportPath,
	hasExportStream,
	isOwnedExportPath,
	moveOwnedExportPath,
	openExportStream,
	registerOwnedExportPath,
	replaceOwnedExportPath,
	writeToExportStream,
} from "./exportStream";

async function readBytes(filePath: string): Promise<Uint8Array> {
	return new Uint8Array(await fs.readFile(filePath));
}

describe("exportStream", () => {
	it("rejects writes, closes and saves from a different renderer", async () => {
		const { tempPath, streamId } = await openExportStream({ extension: "mp4" }, 42);
		expect(() => assertExportStreamOwner(streamId, 42)).not.toThrow();
		expect(() => assertExportStreamOwner(streamId, 43)).toThrow();
		expect(isOwnedExportPath(tempPath, 42)).toBe(true);
		expect(isOwnedExportPath(tempPath, 43)).toBe(false);
		await closeExportStream(streamId, { abort: true });
		expect(() => assertExportStreamOwner(streamId, 42)).toThrow();
	});
	const openedTempPaths: string[] = [];

	beforeAll(async () => {
		await fs.mkdir(TMP_ROOT, { recursive: true });
	});

	afterAll(async () => {
		await fs.rm(TMP_ROOT, { recursive: true, force: true });
	});

	beforeEach(() => {
		openedTempPaths.length = 0;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await cleanupAllExportStreams();
		await Promise.allSettled(
			openedTempPaths.map((tempPath) => fs.rm(tempPath, { force: true })),
		);
	});

	it("completes a short positional write before reporting the output size", async () => {
		const open = vi.spyOn(fs, "open");
		const { streamId, tempPath } = await openExportStream();
		const handle = await open.mock.results[0].value;
		const write = handle.write.bind(handle);
		vi.spyOn(handle, "write").mockImplementationOnce(() => write(Buffer.from([7]), 0, 1, 2));
		await writeToExportStream(streamId, 2, new Uint8Array([7, 8, 9]));
		expect((await closeExportStream(streamId)).bytesWritten).toBe(5);
		expect(Array.from(await readBytes(tempPath))).toEqual([0, 0, 7, 8, 9]);
	});

	it("discards partial output after a failed write", async () => {
		const open = vi.spyOn(fs, "open");
		const { streamId, tempPath } = await openExportStream();
		await writeToExportStream(streamId, 0, new Uint8Array([1]));
		const handle = await open.mock.results[0].value;
		vi.spyOn(handle, "write").mockRejectedValueOnce(new Error("disk full"));
		await expect(writeToExportStream(streamId, 1, new Uint8Array([2]))).rejects.toThrow(
			"disk full",
		);
		await expect(closeExportStream(streamId)).rejects.toThrow("disk full");
		expect(isOwnedExportPath(tempPath)).toBe(false);
		await expect(fs.stat(tempPath)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("persists multiple chunks in order and reports the highest watermark on close", async () => {
		const { streamId, tempPath } = await openExportStream();
		openedTempPaths.push(tempPath);
		expect(hasExportStream(streamId)).toBe(true);

		await writeToExportStream(streamId, 0, new Uint8Array([1, 2, 3, 4]));
		await writeToExportStream(streamId, 4, new Uint8Array([5, 6, 7, 8]));

		const result = await closeExportStream(streamId);
		expect(result.tempPath).toBe(tempPath);
		expect(result.bytesWritten).toBe(8);

		const bytes = await readBytes(tempPath);
		expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(hasExportStream(streamId)).toBe(false);
	});

	it("supports out-of-order writes and keeps the watermark at the highest offset", async () => {
		const { streamId, tempPath } = await openExportStream();
		openedTempPaths.push(tempPath);

		await writeToExportStream(streamId, 16, new Uint8Array([0xff, 0xee]));
		await writeToExportStream(streamId, 0, new Uint8Array([0x01, 0x02]));

		const result = await closeExportStream(streamId);
		expect(result.bytesWritten).toBe(18);

		const bytes = await readBytes(tempPath);
		expect(bytes.byteLength).toBe(18);
		expect(bytes[0]).toBe(0x01);
		expect(bytes[1]).toBe(0x02);
		expect(bytes[16]).toBe(0xff);
		expect(bytes[17]).toBe(0xee);
	});

	it("removes the temp file when closed with abort and returns a null tempPath", async () => {
		const { streamId, tempPath } = await openExportStream();
		openedTempPaths.push(tempPath);
		await writeToExportStream(streamId, 0, new Uint8Array([9, 9, 9]));

		const result = await closeExportStream(streamId, { abort: true });

		await expect(fs.access(tempPath)).rejects.toThrow();
		expect(hasExportStream(streamId)).toBe(false);
		expect(result.tempPath).toBeNull();
		expect(result.bytesWritten).toBe(0);
		expect(isOwnedExportPath(tempPath)).toBe(false);
	});

	it("tracks open temp paths in the owned-path registry until close", async () => {
		const { streamId, tempPath } = await openExportStream();
		openedTempPaths.push(tempPath);

		expect(isOwnedExportPath(tempPath)).toBe(true);
		// Spoofed paths must not satisfy the registry check.
		expect(isOwnedExportPath("/tmp/not-ours.mp4")).toBe(false);

		// A successful close keeps ownership so callers can still move or discard
		// the file via the subsequent IPC call.
		const result = await closeExportStream(streamId);
		expect(result.tempPath).toBe(tempPath);
		expect(isOwnedExportPath(tempPath)).toBe(true);
	});

	it("rejects writes after the stream has been aborted", async () => {
		const { streamId, tempPath } = await openExportStream();
		openedTempPaths.push(tempPath);
		await closeExportStream(streamId, { abort: true });

		await expect(writeToExportStream(streamId, 0, new Uint8Array([1]))).rejects.toThrow(
			/Export stream not found/,
		);
	});

	it("rejects an extension that would escape the temp directory", async () => {
		await expect(openExportStream({ extension: "mp4/../etc/passwd" })).rejects.toThrow(
			/Invalid export stream extension/,
		);
		await expect(openExportStream({ extension: ".." })).rejects.toThrow(
			/Invalid export stream extension/,
		);
		await expect(openExportStream({ extension: "MP4" })).rejects.toThrow(
			/Invalid export stream extension/,
		);
	});

	it("cleans only the abandoned renderer's open and completed files", async () => {
		const active = await openExportStream(undefined, 4);
		const finished = await openExportStream(undefined, 4);
		const other = await openExportStream(undefined, 5);
		await closeExportStream(finished.streamId);
		await closeExportStream(other.streamId);
		const nativePath = path.join(TMP_ROOT, "recordly-export-video-123-abcd.mp4");
		const unownedPath = path.join(TMP_ROOT, "recordly-export-video-123-else.mp4");
		await fs.writeFile(nativePath, "native");
		await fs.writeFile(unownedPath, "keep");
		await registerOwnedExportPath(nativePath, { rendererId: 4 });

		await cleanupAllExportStreams(4);

		expect(hasExportStream(active.streamId)).toBe(false);
		for (const candidate of [
			path.dirname(active.tempPath),
			path.dirname(finished.tempPath),
			nativePath,
		]) {
			await expect(fs.stat(candidate)).rejects.toMatchObject({ code: "ENOENT" });
		}
		await expect(fs.stat(other.tempPath)).resolves.toBeDefined();
		await expect(fs.readFile(unownedPath, "utf8")).resolves.toBe("keep");
	});

	it("lets an in-progress save finish while abandoning its renderer", async () => {
		const { streamId, tempPath } = await openExportStream(undefined, 6);
		await writeToExportStream(streamId, 0, new Uint8Array([2, 4, 6]));
		await closeExportStream(streamId);
		const destination = path.join(path.dirname(tempPath), "selected-by-user.mp4");
		let finishMove = () => {};
		const ready = new Promise<void>((resolve) => {
			finishMove = resolve;
		});
		const save = moveOwnedExportPath(tempPath, async () => {
			await ready;
			await fs.rename(tempPath, destination);
		});
		const abandonment = cleanupAllExportStreams(6);
		finishMove();
		await expect(save).resolves.toBe(true);
		await abandonment;

		await expect(readBytes(destination)).resolves.toEqual(new Uint8Array([2, 4, 6]));
		expect(isOwnedExportPath(tempPath)).toBe(false);
	});

	it("preserves stream directory ownership when muxing replaces the temp file", async () => {
		const { streamId, tempPath } = await openExportStream();
		await closeExportStream(streamId);
		const muxedPath = tempPath.replace(/\.mp4$/, "-final.mp4");
		await fs.rename(tempPath, muxedPath);
		await replaceOwnedExportPath(tempPath, muxedPath);

		await expect(discardOwnedExportPath(muxedPath)).resolves.toBe(true);
		await expect(fs.stat(path.dirname(tempPath))).rejects.toMatchObject({ code: "ENOENT" });
	});
});
