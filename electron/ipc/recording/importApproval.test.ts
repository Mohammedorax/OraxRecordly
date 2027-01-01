import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveApprovedLocalMediaPath } from "../project/manager";
import { approvedLocalReadPaths, setCustomRecordingsDir, setRecordingsDirLoaded } from "../state";
import { importRecording } from "./importRecording";

// Keep the custom library and the external fixture outside every automatically
// allowed prefix, including Electron's temp folder. Exercise the real manager.
const paths = vi.hoisted(() => ({ app: "", library: "", root: "" }));
vi.mock("electron", () => ({
	app: { getPath: () => paths.app, getAppPath: () => paths.app, isPackaged: false },
	shell: {},
}));
vi.mock("../../appPaths", () => ({
	USER_DATA_PATH: "recordly-test-user-data",
	RECORDINGS_DIR: "recordly-test-legacy",
	getDefaultRecordingsDir: () => paths.app,
}));
vi.mock("../../mediaServer", () => ({
	getMediaServerBaseUrl: () => "http://127.0.0.1:9999",
	buildMediaUrl: () => "/video",
}));

beforeEach(async () => {
	paths.root = await fs.realpath(
		await fs.mkdtemp(path.join(os.tmpdir(), "recordly-custom-import-")),
	);
	paths.app = path.join(paths.root, "app");
	paths.library = path.join(paths.root, "custom");
	await fs.mkdir(paths.app);
	await fs.mkdir(paths.library);
	setCustomRecordingsDir(paths.library);
	setRecordingsDirLoaded(true);
	approvedLocalReadPaths.clear();
});
afterEach(async () => {
	setCustomRecordingsDir(null);
	setRecordingsDirLoaded(false);
	approvedLocalReadPaths.clear();
	await fs.rm(paths.root, { recursive: true, force: true, maxRetries: 3 });
});

it("approves a current source alias only through the canonical custom library entry", async () => {
	const current = path.join(paths.library, "Base.mp4");
	const added = path.join(paths.library, "Added.mp4");
	const other = path.join(paths.library, "unrelated.mp4");
	const ffmpeg = createRequire(import.meta.url)("ffmpeg-static") as string;
	await promisify(execFile)(
		ffmpeg,
		[
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"color=s=160x90:r=30:d=1",
			"-c:v",
			"libx264",
			"-threads",
			"1",
			current,
		],
		{ windowsHide: true },
	);
	await fs.copyFile(current, added);
	await fs.copyFile(current, other);
	const alias = path.join(paths.root, "alias");
	await fs.symlink(paths.library, alias, process.platform === "win32" ? "junction" : "dir");
	const candidate =
		process.platform === "win32"
			? path.join(paths.library, "base.mp4")
			: path.join(alias, "Base.mp4");
	expect(await fs.realpath(candidate)).toBe(current);
	expect(await resolveApprovedLocalMediaPath(candidate)).toBeNull();
	const result = await importRecording(candidate, added);
	expect(result.totalDurationMs).toBeCloseTo(2000, -1);
	expect(await resolveApprovedLocalMediaPath(candidate)).toBe(current);
	expect(await resolveApprovedLocalMediaPath(other)).toBeNull();
}, 60000);

it("does not approve an external current source or an alias pointing outside the custom library", async () => {
	const added = path.join(paths.library, "added.mp4");
	const outside = path.join(paths.root, "external");
	await fs.mkdir(outside);
	const current = path.join(outside, "other.mp4");
	await fs.writeFile(current, "external");
	await fs.writeFile(added, "library");
	const alias = path.join(paths.library, "linked");
	await fs.symlink(outside, alias, process.platform === "win32" ? "junction" : "dir");
	for (const candidate of [current, path.join(alias, "other.mp4")]) {
		await expect(importRecording(candidate, added)).rejects.toThrow(
			"Current video is no longer available",
		);
		expect(await resolveApprovedLocalMediaPath(candidate)).toBeNull();
	}
	expect(approvedLocalReadPaths).toEqual(new Set([added]));
});
