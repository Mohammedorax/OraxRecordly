import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ root: "", approved: new Set<string>() }));
vi.mock("electron", () => ({
	app: { getPath: () => state.root, getAppPath: () => process.cwd(), isPackaged: false },
	shell: {
		trashItem: vi.fn(async (file: string) => {
			await fs.mkdir(path.join(state.root, ".test-trash"), { recursive: true });
			await fs.rename(file, path.join(state.root, ".test-trash", path.basename(file)));
		}),
	},
}));
vi.mock("../../appPaths", () => ({
	USER_DATA_PATH: "/tmp/recordly-test",
	RECORDINGS_DIR: "/tmp/recordly-test",
}));
vi.mock("../utils", () => ({
	getRecordingsDir: async () => state.root,
	getTelemetryPathForVideo: (file: string) => `${file}.cursor.json`,
	parseJsonWithByteOrderMark: JSON.parse,
	normalizeVideoSourcePath: (file: string) => file,
	getScreen: vi.fn(),
}));
vi.mock("../../mediaServer", () => ({
	getMediaServerBaseUrl: () => "http://127.0.0.1:9999",
	buildMediaUrl: (server: string, file: string) =>
		`${server}/video?path=${encodeURIComponent(file)}`,
}));
vi.mock("../project/manager", () => ({
	rememberApprovedLocalReadPath: async (file: string) => {
		state.approved.add(file);
	},
	resolveApprovedLocalMediaPath: async (file: string) => (state.approved.has(file) ? file : null),
	isPathInsideDirectory: (file: string, root: string) => file.startsWith(`${root}${path.sep}`),
}));

import { getCompanionAudioFallbackInfo } from "./diagnostics";
import { discardRecordingImport, importRecording } from "./importRecording";
import { clearRecordingTrashUndo, listRecordings, setRecordingsRemoved } from "./library";
import { getRecordingThumbnail } from "./thumbnail";

const require = createRequire(import.meta.url);
const ffmpeg = require("ffmpeg-static") as string;
const run = promisify(execFile);
beforeEach(async () => {
	state.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recordly-library-")));
	state.approved.clear();
});
afterEach(async () => {
	await clearRecordingTrashUndo();
	await fs.rm(state.root, { recursive: true, force: true });
});

it("lists footage from the root and the cache folder but never a finished export", async () => {
	const rootRecording = path.join(state.root, "recording-1700000000000.mp4");
	const cacheDirectory = path.join(state.root, "Cache");
	const cachedRecording = path.join(cacheDirectory, "recording-1700000000001.mp4");
	const finishedExport = path.join(state.root, "export-1700000000002.mp4");
	await fs.mkdir(cacheDirectory, { recursive: true });
	for (const file of [rootRecording, cachedRecording, finishedExport]) {
		await fs.writeFile(file, "fixture");
	}

	const listed = (await listRecordings()).map((entry) => entry.path).sort();

	expect(listed).toEqual([cachedRecording, rootRecording].sort());
});

it("removes only the selected cache recording and its exact sidecars", async () => {
	const cache = path.join(state.root, "Cache");
	await fs.mkdir(cache);
	const root = path.join(state.root, "demo.mp4");
	const cached = path.join(cache, "demo.mp4");
	const adjacent = path.join(cache, "demo.other.mic.wav");
	const mic = path.join(cache, "demo.mic.wav");
	for (const file of [root, cached, adjacent, mic]) await fs.writeFile(file, file);
	await setRecordingsRemoved([cached], true);
	await expect(fs.readFile(root, "utf8")).resolves.toBe(root);
	await expect(fs.readFile(adjacent, "utf8")).resolves.toBe(adjacent);
	for (const file of [cached, mic])
		await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
	await setRecordingsRemoved([cached], false);
	for (const file of [cached, mic]) await expect(fs.readFile(file, "utf8")).resolves.toBe(file);
});

it("restores same-name footage and companions to both original directories", async () => {
	const cache = path.join(state.root, "Cache");
	await fs.mkdir(cache);
	const videos = [state.root, cache].map((dir) => path.join(dir, "take.webm"));
	const files = videos.flatMap((video) => [
		video,
		`${video}.cursor.json`,
		video.replace(".webm", ".mic.webm.json"),
	]);
	for (const file of files) await fs.writeFile(file, file);
	await setRecordingsRemoved(videos, true);
	await expect(listRecordings(true)).resolves.toEqual([]);
	await setRecordingsRemoved(videos.reverse(), false);
	for (const file of files) await expect(fs.readFile(file, "utf8")).resolves.toBe(file);
});

it("rolls back a partially staged multi-directory removal", async () => {
	const cache = path.join(state.root, "Cache");
	await fs.mkdir(cache);
	const files = [state.root, cache].map((dir) => path.join(dir, "take.mp4"));
	for (const file of files) await fs.writeFile(file, file);
	const rename = fs.rename.bind(fs);
	const spy = vi.spyOn(fs, "rename").mockImplementation(async (file, destination) => {
		if (file === files[1]) throw new Error("locked");
		await rename(file, destination);
	});
	try {
		await expect(setRecordingsRemoved(files, true)).rejects.toThrow("locked");
	} finally {
		spy.mockRestore();
	}
	for (const file of files) await expect(fs.readFile(file, "utf8")).resolves.toBe(file);
	expect((await fs.readdir(state.root)).sort()).toEqual(["Cache", "take.mp4"]);
});

it("recovers an interrupted removal on refresh without replacing a newer recording", async () => {
	const staged = await fs.mkdtemp(path.join(state.root, ".recordly-removing-"));
	await fs.mkdir(path.join(staged, "Cache"));
	await fs.mkdir(path.join(state.root, "Cache"));
	await fs.writeFile(path.join(staged, "Cache", "take.mp4"), "cache");
	await fs.writeFile(path.join(staged, "take.mp4"), "old");
	await fs.writeFile(path.join(staged, "take.mic.wav"), "original audio");
	await fs.writeFile(path.join(state.root, "take.mp4"), "new");
	const restored = await listRecordings();
	expect(restored).toHaveLength(2);
	await expect(fs.readFile(path.join(state.root, "Cache", "take.mp4"), "utf8")).resolves.toBe(
		"cache",
	);
	await expect(fs.readFile(path.join(state.root, "take.mp4"), "utf8")).resolves.toBe("new");
	await expect(fs.readFile(path.join(staged, "take.mp4"), "utf8")).resolves.toBe("old");
	await expect(fs.readFile(path.join(staged, "take.mic.wav"), "utf8")).resolves.toBe(
		"original audio",
	);
	await expect(fs.access(path.join(state.root, "take.mic.wav"))).rejects.toMatchObject({
		code: "ENOENT",
	});
});

it("rejects a linked Cache folder for listing and removal", async () => {
	const unrelated = path.join(state.root, "other");
	const cache = path.join(state.root, "Cache");
	await fs.mkdir(unrelated);
	await fs.writeFile(path.join(unrelated, "take.mp4"), "untouched");
	await fs.symlink(unrelated, cache, process.platform === "win32" ? "junction" : "dir");
	await expect(listRecordings()).resolves.toEqual([]);
	await expect(setRecordingsRemoved([path.join(cache, "take.mp4")], true)).rejects.toThrow(
		"unavailable",
	);
	await expect(fs.readFile(path.join(unrelated, "take.mp4"), "utf8")).resolves.toBe("untouched");
});

it("still lists remaining recordings when a file disappears mid-refresh", async () => {
	const missing = path.join(state.root, "first.mp4");
	const kept = path.join(state.root, "second.mp4");
	await fs.writeFile(missing, "first");
	await fs.writeFile(kept, "second");
	const lstat = fs.lstat.bind(fs);
	const spy = vi.spyOn(fs, "lstat").mockImplementation(async (file) => {
		if (file === missing) await fs.unlink(missing);
		return lstat(file);
	});
	try {
		expect((await listRecordings()).map((entry) => entry.path)).toEqual([kept]);
	} finally {
		spy.mockRestore();
	}
});

it("lists recordings, moves recordings and their companions to Trash with reversible removals, and excludes companion media and symlinks", async () => {
	const first = path.join(state.root, "recording-old.mp4");
	const second = path.join(state.root, "recording-new.mov");
	for (const name of [
		first,
		second,
		path.join(state.root, "recording-new.webcam.mp4"),
		path.join(state.root, "recording-new.mic.wav"),
	])
		await fs.writeFile(name, "fixture");
	await fs.symlink(first, path.join(state.root, "linked.mp4"));
	expect((await listRecordings()).map((entry) => entry.path).sort()).toEqual(
		[first, second].sort(),
	);
	await setRecordingsRemoved([first, second], true);
	expect(await listRecordings()).toEqual([]);
	await expect(fs.access(first)).rejects.toThrow();
	await expect(fs.access(path.join(state.root, "recording-new.mic.wav"))).rejects.toThrow();
	expect(
		(await fs.readdir(state.root)).filter((name) => name.startsWith(".recordly-trash-")),
	).toHaveLength(1);
	await setRecordingsRemoved([first, second], false);
	expect(await listRecordings()).toHaveLength(2);
	expect(await fs.readFile(first, "utf8")).toBe("fixture");
	expect(await fs.readFile(path.join(state.root, "recording-new.mic.wav"), "utf8")).toBe(
		"fixture",
	);
	await expect(setRecordingsRemoved(["/tmp/outside.mp4"], true)).rejects.toThrow("outside");
});

it("imports different-sized recordings with playable video, separate audio, stable offsets, and untouched originals", async () => {
	const base = path.join(state.root, "recording-base.mp4");
	const added = path.join(state.root, "recording-added.mp4");
	await run(ffmpeg, [
		"-v",
		"error",
		"-f",
		"lavfi",
		"-i",
		"color=c=red:s=160x90:r=30:d=1",
		"-f",
		"lavfi",
		"-i",
		"sine=frequency=440:duration=1",
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-shortest",
		base,
	]);
	await run(ffmpeg, [
		"-v",
		"error",
		"-f",
		"lavfi",
		"-i",
		"color=c=blue:s=90x160:r=30:d=1",
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		added,
	]);
	// Legacy webcam media and manifests written by older versions must stay
	// ignored rather than being mistaken for another recording.
	const webcam = added.replace(".mp4", "-webcam.mp4");
	await fs.writeFile(webcam, "fixture");
	await fs.writeFile(
		added.replace(".mp4", ".recordly-session.json"),
		JSON.stringify({ version: 2, webcamFileName: path.basename(webcam), timeOffsetMs: 200 }),
	);
	await fs.writeFile(
		`${added}.cursor.json`,
		JSON.stringify({
			samples: [
				{ timeMs: 200, cx: 0.2, cy: 0.4, interactionType: "click", cursorType: "pointer" },
				{
					timeMs: 260,
					cx: 0.2,
					cy: 0.4,
					interactionType: "mouseup",
					cursorType: "pointer",
				},
				{ timeMs: 600, cx: 0.4, cy: 0.5, interactionType: "right-click" },
			],
		}),
	);
	const original = await fs.readFile(base);
	await listRecordings();
	const thumbnail = await getRecordingThumbnail(base);
	expect(thumbnail).toMatch(/^data:image\/jpeg;base64,/);
	const jpeg = Buffer.from(thumbnail.split(",")[1], "base64");
	expect([...jpeg.subarray(0, 2)]).toEqual([0xff, 0xd8]);
	expect(await getRecordingThumbnail(base)).toBe(thumbnail);
	await expect(getRecordingThumbnail("/tmp/unapproved.mp4")).rejects.toThrow("outside");
	const result = await importRecording(base, added);
	expect(result.sourceStartMs).toBeCloseTo(1000, -1);
	expect(result.durationMs).toBeCloseTo(1000, -1);
	const cursor = JSON.parse(await fs.readFile(`${result.path}.cursor.json`, "utf8")).samples;
	expect(
		cursor.map((point: { timeMs: number; interactionType: string }) => [
			point.timeMs,
			point.interactionType,
		]),
	).toEqual([
		[1200, "click"],
		[1260, "mouseup"],
		[1600, "right-click"],
	]);
	expect(cursor[0].cursorType).toBe("pointer");
	expect(cursor[0].cx).toBeCloseTo(0.405078125);
	const companions = await getCompanionAudioFallbackInfo(result.path);
	expect(companions.paths).toHaveLength(2);
	expect(companions.paths.every((file) => file.endsWith(".wav"))).toBe(true);
	await run(ffmpeg, ["-v", "error", "-i", result.path, "-f", "null", "-"]);
	const pixels = await run(
		ffmpeg,
		[
			"-v",
			"error",
			"-ss",
			"1.5",
			"-i",
			result.path,
			"-vf",
			"crop=2:2:80:44",
			"-frames:v",
			"1",
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
			"-",
		],
		{ encoding: "buffer" },
	);
	expect(pixels.stdout[2]).toBeGreaterThan(200); // blue centre survives aspect-ratio fitting
	const second = await importRecording(result.path, added);
	expect(second.sourceStartMs).toBeCloseTo(2000, -1);
	await discardRecordingImport(result.path);
	await expect(fs.access(result.path)).rejects.toThrow();
	await expect(fs.access(result.path.replace(/\.mp4$/, ".mic.wav"))).rejects.toThrow();
	await expect(fs.access(`${result.path}.cursor.json`)).rejects.toThrow();
	await expect(fs.access(second.path)).resolves.toBeUndefined();
	expect(await fs.readFile(base)).toEqual(original);
	expect((await listRecordings()).map((entry) => entry.path).sort()).toEqual(
		[base, added].sort(),
	);
	await expect(importRecording("/tmp/unapproved.mp4", added)).rejects.toThrow(
		"no longer available",
	);
}, 60000);

it("retains staged originals for undo when the OS refuses Trash", async () => {
	const { shell } = await import("electron");
	const file = path.join(state.root, "recording-failure.mp4");
	await fs.writeFile(file, "original");
	await setRecordingsRemoved([file], true);
	vi.mocked(shell.trashItem).mockRejectedValueOnce(new Error("Trash unavailable"));
	await expect(clearRecordingTrashUndo()).rejects.toThrow("Trash unavailable");
	await setRecordingsRemoved([file], false);
	expect(await fs.readFile(file, "utf8")).toBe("original");
});

it("undo never overwrites a new file at the original location", async () => {
	const file = path.join(state.root, "recording-conflict.mp4");
	await fs.writeFile(file, "original");
	await setRecordingsRemoved([file], true);
	await fs.writeFile(file, "new recording");
	await expect(setRecordingsRemoved([file], false)).rejects.toThrow("already exists");
	expect(await fs.readFile(file, "utf8")).toBe("new recording");
});

it("cancels an active import and removes partial outputs without changing originals", async () => {
	const base = path.join(state.root, "recording-base.mp4");
	const added = path.join(state.root, "recording-added.mp4");
	await run(ffmpeg, [
		"-v",
		"error",
		"-f",
		"lavfi",
		"-i",
		"color=c=red:s=640x480:r=30:d=10",
		"-c:v",
		"libx264",
		// The fixture only needs decodable frames. Keep its setup inexpensive on busy runners.
		"-preset",
		"ultrafast",
		"-threads",
		"2",
		"-pix_fmt",
		"yuv420p",
		base,
	]);
	await fs.copyFile(base, added);
	state.approved.add(base);
	const original = await fs.readFile(base);
	const controller = new AbortController();
	const importing = importRecording(base, added, controller.signal);
	const rejected = expect(importing).rejects.toMatchObject({ name: "AbortError" });
	await vi.waitFor(async () => {
		const files = await fs.readdir(path.join(state.root, ".recordly-media"));
		expect(files.some((name) => name.startsWith("import-"))).toBe(true);
	});
	controller.abort();
	await rejected;
	expect(await fs.readdir(path.join(state.root, ".recordly-media"))).toEqual([]);
	expect(await fs.readFile(base)).toEqual(original);
	expect(await fs.readFile(added)).toEqual(original);
});

it("restores on volumes without hard links and preserves conflicts", async () => {
	const file = path.join(state.root, "recording-exfat.mp4");
	await fs.writeFile(file, "recording");
	await setRecordingsRemoved([file], true);
	const link = vi
		.spyOn(fs, "link")
		.mockRejectedValue(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
	try {
		await setRecordingsRemoved([file], false);
		expect(await fs.readFile(file, "utf8")).toBe("recording");
	} finally {
		link.mockRestore();
	}
});

it("Raw includes sidecar media sources without including metadata or symlinks", async () => {
	const files = ["screen.mp4", "screen.webcam.mp4", "screen.mic.wav", "screen.system.m4a"];
	for (const name of [...files, "screen.cursor.json"])
		await fs.writeFile(path.join(state.root, name), "fixture");
	await fs.symlink(path.join(state.root, "screen.mp4"), path.join(state.root, "linked.mp4"));
	expect((await listRecordings(true)).map((entry) => entry.name).sort()).toEqual(files.sort());
	expect((await listRecordings()).map((entry) => entry.name)).toEqual(["screen.mp4"]);
});
it("checks only selected import paths after recovering a staged recording", async () => {
	const cache = path.join(state.root, "Cache");
	const pending = path.join(state.root, ".recordly-removing-aBc123");
	const added = path.join(cache, "take.mp4");
	const current = path.join(state.root, "current.mp4");
	const unrelated = path.join(state.root, "other.mp4");
	await fs.mkdir(cache);
	await fs.mkdir(path.join(pending, "Cache"), { recursive: true });
	await fs.writeFile(path.join(pending, "Cache", "take.mp4"), "pending");
	await fs.writeFile(current, "current");
	await fs.writeFile(unrelated, "other");
	const stat = vi.spyOn(fs, "lstat");
	try {
		const entries = await listRecordings(false, new Set([current, added]));
		expect(entries.map((item) => item.path).sort()).toEqual([current, added].sort());
		expect(state.approved).toEqual(new Set([current, added]));
		expect(stat).not.toHaveBeenCalledWith(unrelated);
		expect(await fs.readFile(added, "utf8")).toBe("pending");
	} finally {
		stat.mockRestore();
	}
});

it("keeps exact path, export, empty file and junction checks during targeted imports", async () => {
	const nested = path.join(state.root, "outside");
	const cache = path.join(state.root, "Cache");
	await fs.mkdir(nested);
	await fs.symlink(nested, cache, process.platform === "win32" ? "junction" : "dir");
	await fs.writeFile(path.join(nested, "video.mp4"), "media");
	for (const name of ["take.mp4", "export-test.mp4", "take.webcam.mp4", "empty.mp4"]) {
		await fs.writeFile(path.join(state.root, name), name === "empty.mp4" ? "" : "media");
	}
	for (const target of [
		"TAKE.mp4",
		"export-test.mp4",
		"take.webcam.mp4",
		"empty.mp4",
		"Cache/video.mp4",
		"outside/video.mp4",
	]) {
		await expect(importRecording("missing", path.join(state.root, target))).rejects.toThrow(
			"Recording is no longer in Videos",
		);
	}
	expect(state.approved.size).toBe(0);
});
