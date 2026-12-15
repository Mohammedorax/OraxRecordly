import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ffmpeg from "ffmpeg-static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	beginBrowserCapture,
	recoverBrowserCaptures,
	storeCompleteRecording,
} from "./browserCapture";
import { validateRecordedVideo } from "./diagnostics";

vi.mock("../ffmpeg/binary", () => ({ getFfmpegBinaryPath: () => ffmpeg }));
vi.mock("../utils", () => ({}));

let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-browser-"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(dir, { recursive: true, force: true });
});

const name = "recording-123.webm";
const bytes = (value: string) => new TextEncoder().encode(value).buffer;

async function interruptedPart(dead = true) {
	const part = path.join(
		dir,
		`.recordly-capture-${process.pid + 1}-00000000-0000-0000-0000-000000000000-recording-777.mp4.part`,
	);
	await fs.writeFile(part, "interrupted");
	vi.spyOn(process, "kill").mockImplementation(() => {
		throw Object.assign(new Error(), { code: dead ? "ESRCH" : "EPERM" });
	});
	vi.spyOn(fs, "statfs").mockResolvedValue({ bavail: 0, bsize: 4096 } as Awaited<
		ReturnType<typeof fs.statfs>
	>);
	return part;
}

it("leaves another process's recording untouched when its status is uncertain", async () => {
	const part = await interruptedPart(false);
	const review = vi.fn();
	await recoverBrowserCaptures(dir, "unused", vi.fn(), review);
	expect(review).not.toHaveBeenCalled();
	expect(await fs.readdir(dir)).toEqual([path.basename(part)]);
});

it("claims an interrupted recording exclusively even if recovery starts twice", async () => {
	const part = await interruptedPart();
	const review = vi.fn(async () => {
		const other = vi.fn();
		await recoverBrowserCaptures(dir, "unused", vi.fn(), other);
		expect(other).not.toHaveBeenCalled();
		return "keep" as const;
	});
	await recoverBrowserCaptures(dir, "unused", vi.fn(), review);
	expect(review).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ reason: "space", size: 11 }),
	);
	expect(await fs.readFile(part, "utf8")).toEqual("interrupted");
});

it("retries a copy without replacing an existing file or removing the source", async () => {
	const part = await interruptedPart();
	const copyTo = path.join(dir, "copy.part");
	const existing = path.join(dir, "taken.part");
	await fs.writeFile(existing, "original");
	const review = vi
		.fn()
		.mockResolvedValueOnce({ copyTo: existing })
		.mockResolvedValueOnce({ copyTo });
	await recoverBrowserCaptures(dir, "unused", vi.fn(), review);
	expect(review).toHaveBeenLastCalledWith(expect.objectContaining({ reason: "copy" }));
	expect(await fs.readFile(existing, "utf8")).toBe("original");
	expect(await fs.readFile(copyTo, "utf8")).toBe("interrupted");
	expect(await fs.readFile(part, "utf8")).toBe("interrupted");
});

it("discards only the reviewed capture when explicitly requested", async () => {
	await interruptedPart();
	await fs.writeFile(path.join(dir, "other.mp4"), "unrelated");
	await recoverBrowserCaptures(dir, "unused", vi.fn(), async () => "discard");
	expect(await fs.readdir(dir)).toEqual(["other.mp4"]);
});

it("requests a stop before the remaining space is consumed by remuxing", async () => {
	const session = await beginBrowserCapture(dir, name);
	vi.spyOn(fs, "statfs").mockResolvedValueOnce({ bavail: 100, bsize: 4096 } as Awaited<
		ReturnType<typeof fs.statfs>
	>);
	await expect(session.append(bytes("first"))).resolves.toBe(true);
	await session.append(bytes("last"));
	await session.close(true);
});

it("does not recover a canceled recording after a failed unlink", async () => {
	const session = await beginBrowserCapture(dir, name);
	await session.append(bytes("never restore"));
	vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("locked"));
	await expect(session.close(true)).rejects.toThrow("locked");
	expect((await fs.readdir(dir))[0]).toMatch(/\.discarded$/);
	await recoverBrowserCaptures(dir, "unused", vi.fn());
	expect(await fs.readdir(dir)).toEqual([]);
});

it("keeps the flushed original if a non-linking drive runs out of space", async () => {
	vi.spyOn(fs, "link").mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOTSUP" }));
	vi.spyOn(fs, "copyFile").mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOSPC" }));
	await expect(storeCompleteRecording(dir, name, bytes("take"))).rejects.toThrow("Saved copy:");
	const files = await fs.readdir(dir);
	expect(files).toHaveLength(1);
	expect(await fs.readFile(path.join(dir, files[0]), "utf8")).toBe("take");
});

it("copies exclusively on drives without hard links", async () => {
	vi.spyOn(fs, "link").mockRejectedValue(Object.assign(new Error(), { code: "ENOTSUP" }));
	const file = await storeCompleteRecording(dir, name, bytes("take"));
	await expect(storeCompleteRecording(dir, name, bytes("new"))).rejects.toMatchObject({
		code: "EEXIST",
	});
	const [savedCopy] = (await fs.readdir(dir)).filter((item) => item !== name);
	expect(await fs.readFile(path.join(dir, savedCopy), "utf8")).toBe("new");
	expect(await fs.readFile(file, "utf8")).toBe("take");
});

it("never overwrites a recording with the same timestamp", async () => {
	const file = await storeCompleteRecording(dir, name, bytes("first"));
	await expect(storeCompleteRecording(dir, name, bytes("second"))).rejects.toMatchObject({
		code: "EEXIST",
	});
	expect(await fs.readFile(file, "utf8")).toBe("first");
	const [savedCopy] = (await fs.readdir(dir)).filter((item) => item !== name);
	expect(await fs.readFile(path.join(dir, savedCopy), "utf8")).toBe("second");
});

it("never publishes a capture before close finishes or after it was discarded", async () => {
	const session = await beginBrowserCapture(dir, name);
	await session.append(bytes("data"));
	const validate = vi.fn();
	await expect(session.save("unused", validate)).rejects.toThrow("not finalized");
	await session.close(true);
	await expect(session.save("unused", validate)).rejects.toThrow("not finalized");
	expect(validate).not.toHaveBeenCalled();
});

it("checks the disk again on a burst even if the normal sync interval has not elapsed", async () => {
	const session = await beginBrowserCapture(dir, name);
	const disk = vi.spyOn(fs, "statfs");
	vi.spyOn(Date, "now").mockReturnValue(1234567);
	await session.append(bytes("data"));
	disk.mockResolvedValue({ bavail: 1, bsize: 4096 } as Awaited<ReturnType<typeof fs.statfs>>);
	const chunk = new ArrayBuffer(4 * 1024 ** 2);
	for (let i = 0; i < 7; i++) await session.append(chunk);
	await expect(session.append(chunk)).resolves.toBe(true);
	expect(disk).toHaveBeenCalledTimes(2);
	await session.close(true);
}, 15000);

it("keeps writes ordered and removes only the explicitly discarded take", async () => {
	const session = await beginBrowserCapture(dir, name);
	await Promise.all([session.append(bytes("one")), session.append(bytes("two"))]);
	const [file] = await fs.readdir(dir);
	expect(await fs.readFile(path.join(dir, file), "utf8")).toBe("onetwo");
	expect(await recoverBrowserCaptures(dir, "unused", vi.fn())).toEqual([]);
	await session.close(true);
	expect(await fs.readdir(dir)).toEqual([]);
});

describe.skipIf(!ffmpeg || !existsSync(ffmpeg))("browser recording on disk", () => {
	it("keeps a changed source for retry without publishing a stale remux", async () => {
		const session = await beginBrowserCapture(dir, "recording-132.mp4");
		await session.append(
			Uint8Array.from(await fs.readFile("tests/ui/fixtures/filmstrip.mp4")).buffer,
		);
		await session.close(false);
		const [part] = await fs.readdir(dir);
		await expect(
			session.save(ffmpeg!, async () => fs.appendFile(path.join(dir, part), "changed")),
		).rejects.toThrow("changed during finalization");
		expect(await fs.readdir(dir)).toEqual([part]);
	}, 15000);

	it.each(["webm", "mp4"])("finalizes a streamed %s with audio and duration", async (format) => {
		const data = execFileSync(
			ffmpeg!,
			[
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=160x90:rate=12",
				"-f",
				"lavfi",
				"-i",
				"anullsrc=r=48000:cl=stereo",
				"-t",
				"2",
				...(format === "webm"
					? ["-c:v", "libvpx", "-c:a", "libopus"]
					: ["-c:v", "libx264", "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov"]),
				"-f",
				format,
				"pipe:1",
			],
			{ windowsHide: true },
		);
		const session = await beginBrowserCapture(dir, "recording-123." + format);
		for (let i = 0; i < data.length; i += 1024)
			await session.append(Uint8Array.from(data.subarray(i, i + 1024)).buffer);
		await session.close(false);
		const output = await session.save(ffmpeg!, validateRecordedVideo);
		expect((await validateRecordedVideo(output)).durationSeconds).toBeGreaterThan(1.8);
		execFileSync(
			ffmpeg!,
			[
				"-v",
				"error",
				"-xerror",
				"-i",
				output,
				"-map",
				"0:v",
				"-map",
				"0:a",
				"-f",
				"null",
				"-",
			],
			{ windowsHide: true },
		);
		expect(await fs.readdir(dir)).toEqual([path.basename(output)]);
	}, 20000);

	it("recovers a dead process only after validation and keeps failed input for retry", async () => {
		const part = path.join(
			dir,
			".recordly-capture-12345-00000000-0000-0000-0000-000000000000-recording-555.mp4.part",
		);
		await fs.copyFile("tests/ui/fixtures/filmstrip.mp4", part);
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("gone"), { code: "ESRCH" });
		});
		expect(
			await recoverBrowserCaptures(dir, ffmpeg!, async () => {
				throw new Error("invalid");
			}),
		).toEqual([]);
		expect(await fs.readdir(dir)).toEqual([path.basename(part)]);
		const recovered = await recoverBrowserCaptures(dir, ffmpeg!, validateRecordedVideo);
		expect(recovered).toEqual([path.join(dir, "recording-555.mp4")]);
		expect(await fs.readdir(dir)).toEqual(["recording-555.mp4"]);
	}, 15000);
});
