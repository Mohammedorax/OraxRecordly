import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ffmpeg from "ffmpeg-static";
import { expect, it, vi } from "vitest";
import { detectSilentEdges, silentEdges } from "./silenceTrim";

const approved = vi.hoisted(() => vi.fn());
vi.mock("../project/manager", () => ({ resolveApprovedLocalMediaPath: approved }));
vi.mock("./binary", () => ({ getFfmpegBinaryPath: () => ffmpeg }));
it("keeps internal pauses and never deletes completely silent audio", () => {
	const start = (t: number) => "[silencedetect @ 0x11] silence_start: " + t + "\n";
	const end = (t: number) =>
		"[silencedetect @ 0x11] silence_end: " + t + " | silence_duration: 1\n";
	expect(silentEdges(start(1) + end(2), 3000)).toEqual({ from: 0, to: 0 });
	expect(silentEdges(start(0) + end(3), 3000)).toEqual({ from: 0, to: 0 });
	expect(silentEdges(start(0) + end(1) + start(2) + end(3), 3000)).toEqual({
		from: 920,
		to: 920,
	});
});
it("detects both edges of an offset subclip locally without touching its source", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-edge-"));
	try {
		const input = path.join(dir, "spoken.wav");
		execFileSync(
			ffmpeg!,
			[
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"anoisesrc=d=1:r=48000:seed=12",
				"-af",
				"adelay=1000:all=1,apad=pad_dur=1",
				input,
			],
			{ windowsHide: true },
		);
		const original = await fs.readFile(input);
		approved.mockResolvedValueOnce(input);
		const result = await detectSilentEdges(input, 500, 2000);
		expect(result.from).toBeCloseTo(420, 0);
		expect(result.to).toBeCloseTo(420, 0);
		expect((await fs.readFile(input)).equals(original)).toBe(true);
		approved.mockResolvedValueOnce(null);
		await expect(detectSilentEdges(input, 0, 1000)).rejects.toThrow(/unavailable/);
		await expect(detectSilentEdges(input, -1, 1000)).rejects.toThrow(/range/);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 30000);
