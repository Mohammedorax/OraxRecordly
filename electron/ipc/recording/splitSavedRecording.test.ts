import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ffmpeg from "ffmpeg-static";
import { expect, it, vi } from "vitest";
import { getFfprobeBinaryPath } from "../ffmpeg/binary";
import { splitSavedRecording } from "./splitSavedRecording";

vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }));

it("splits on keyframes, keeps embedded audio and preserves the original on every path", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "split-test-"));
	const tools = { ffmpeg: ffmpeg!, ffprobe: getFfprobeBinaryPath() };
	try {
		const cache = path.join(root, "Cache");
		await fs.mkdir(cache);
		const file = path.join(cache, "recording-123.mp4");
		execFileSync(
			tools.ffmpeg,
			[
				"-nostdin",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=160x90:r=10:d=6",
				"-f",
				"lavfi",
				"-i",
				"anullsrc=r=48000:cl=stereo:d=6",
				"-c:v",
				"libx264",
				"-g",
				"10",
				"-bf",
				"0",
				"-c:a",
				"aac",
				file,
			],
			{ windowsHide: true },
		);
		const original = await fs.readFile(file);
		expect(await splitSavedRecording(file, cache, root, 10, tools)).toBeNull();
		await expect(splitSavedRecording(file, root, root, 2, tools)).rejects.toThrow();
		await expect(
			splitSavedRecording(file, cache, root, 2, {
				...tools,
				ffmpeg: path.join(root, "missing"),
			}),
		).rejects.toThrow();
		expect(await fs.readdir(root)).toEqual(["Cache"]);
		const result = await splitSavedRecording(file, cache, root, 2, tools);
		expect(result?.count).toBe(3);
		for (const name of await fs.readdir(result!.directory)) {
			const part = path.join(result!.directory, name);
			execFileSync(
				tools.ffmpeg,
				[
					"-nostdin",
					"-xerror",
					"-v",
					"error",
					"-i",
					part,
					"-map",
					"0:v:0",
					"-map",
					"0:a:0",
					"-f",
					"null",
					"-",
				],
				{ windowsHide: true },
			);
		}
		expect(await fs.readFile(file)).toEqual(original);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30000);
