import fs from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { probeMedia, verifyPlayback } from "./helpers";
import { runSmokeExport } from "./smokeExport";

/**
 * What this covers that nothing else does.
 *
 * `tests/ui` drives the renderer in a browser, and the vitest suites mock the
 * bridge, so neither proves that the shipped application can boot, decode,
 * encode, mux and write a real file. This spec launches `dist-electron/main.cjs`
 * through the app's own automation entry point (`RECORDLY_SMOKE_EXPORT`) and
 * checks the artifact on disk with ffprobe.
 *
 * Known limit: a native console window (the bug behind `childProcess.ts`) is not
 * a BrowserWindow, so it is invisible over CDP. That class of regression is
 * guarded by `electron/childProcessWindowsHide.test.ts`; this spec guards the
 * pipeline it used to be attached to.
 */
test.describe("Electron end-to-end export", () => {
	test("boots the app, renders, and writes a playable MP4", async () => {
		// A black-frame recovery re-renders the whole export once, so the report can
		// take twice as long to arrive on a machine that needs it.
		const run = await runSmokeExport({ reportTimeoutMs: 300_000 });

		try {
			expect(run.report.success, JSON.stringify(run.report)).toBe(true);
			expect(run.report.phase).toBe("saved");
			// A copy of the input would satisfy the file checks below; these prove an
			// encoder actually ran and produced the frames.
			expect(run.report.format).toBe("mp4");
			// The modern pipeline is the default, but a machine whose renderer draws
			// nothing is recovered automatically onto the legacy one, so either is a
			// correct outcome for a successful export.
			expect(["modern", "legacy"]).toContain(run.report.pipelineModel);
			expect(run.report.metrics?.frameCount ?? 0).toBeGreaterThan(0);
			// The legacy pipeline reports its own metric set, so the encoder is only
			// checked when it named itself; the ffprobe checks below are what prove an
			// encoder actually ran.
			if (typeof run.report.metrics?.encodeBackend === "string") {
				expect(run.report.metrics.encodeBackend).not.toBe("");
			}
			expect(run.report.metrics?.effectiveDurationSec ?? 0).toBeGreaterThan(1);
			// The one thing that makes the file worth saving: it has a picture. A
			// renderer that produces black frames (software GPU paths) used to be
			// reported as a plain success.
			if (typeof run.report.metrics?.sampledLuma === "number") {
				expect(run.report.metrics.sampledLuma).toBeGreaterThan(0);
			}

			const stats = await fs.stat(run.outputPath);
			expect(stats.size).toBeGreaterThan(10_000);

			// The artifact must be a real, playable file — not just bytes on disk.
			const probe = await probeMedia(run.outputPath);
			await verifyPlayback(run.outputPath);

			const videoStream = probe.streams.find((stream) => stream.codec_type === "video");
			expect(videoStream, JSON.stringify(probe.streams)).toBeTruthy();
			expect(videoStream?.width ?? 0).toBeGreaterThan(0);
			expect(videoStream?.height ?? 0).toBeGreaterThan(0);
			expect(probe.streams.some((stream) => stream.codec_type === "audio")).toBe(true);
			const durationSeconds = Number(probe.format.duration);
			expect(durationSeconds).toBeGreaterThan(1);
			expect(durationSeconds).toBeLessThan(4);

			// A successful export must leave the open editor alone: rebuilding the
			// preview costs a WebGL context, shader recompiles and a video reload,
			// which the user feels as a freeze right after exporting. The one case
			// that does rebuild it is a recovery onto the other renderer, where the
			// preview no longer matches the pipeline that produced the file.
			expect(run.report.previewKept).toBe(run.report.pipelineModel === "modern");
			await test
				.info()
				.attach("verified-mp4", { path: run.outputPath, contentType: "video/mp4" });
		} finally {
			await run.cleanup();
		}
	});
});
